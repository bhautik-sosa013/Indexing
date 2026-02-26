import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import https from 'https'
import { SymbolNode } from './json.store';
import { OpenRouter } from '@openrouter/sdk';

export interface EmbeddingResult {
    id: string;
    vector: number[];
}

// Symbol kinds worth embedding (skip imports / re-exports)
const EMBEDDABLE_KINDS = new Set([
    'function', 'class', 'method', 'interface', 'type', 'enum', 'namespace',
]);

@Injectable()
export class EmbeddingsService {
    private readonly logger = new Logger(EmbeddingsService.name);
    private client: OpenRouter;
    private model: string;

    // OpenAI allows 2048 inputs per batch, but we keep smaller for safety
    private readonly BATCH_SIZE = 100;

    constructor(private config: ConfigService) {
        this.client = new OpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });
        this.model = "openai/text-embedding-3-small"
    }

    // ─────────────────────────────────────────────────────────────
    // EMBED SYMBOLS — batch across all files
    // ─────────────────────────────────────────────────────────────
    async embedSymbols(symbols: SymbolNode[]): Promise<EmbeddingResult[]> {
        // Filter to meaningful symbols only
        const embeddable = symbols.filter(s => EMBEDDABLE_KINDS.has(s.kind));
        if (!embeddable.length) return [];

        this.logger.log(`🧠 Embedding ${embeddable.length} symbols in batches of ${this.BATCH_SIZE}...`);

        const results: EmbeddingResult[] = [];

        for (let i = 0; i < embeddable.length; i += this.BATCH_SIZE) {
            const batch = embeddable.slice(i, i + this.BATCH_SIZE);
            const batchNum = Math.floor(i / this.BATCH_SIZE) + 1;
            const totalBatches = Math.ceil(embeddable.length / this.BATCH_SIZE);

            this.logger.log(`  Batch ${batchNum}/${totalBatches} (${batch.length} symbols)...`);

            const texts = batch.map(s => this.symbolToText(s));
            const batchResults = await this.jinaEmbedBatch(batch.map(s => s.id), texts);
            results.push(...batchResults);

            // Rate limit guard: 60 req/min on free tier → ~1 req/sec
            if (i + this.BATCH_SIZE < embeddable.length) {
                await this.sleep(500);
            }
        }

        this.logger.log(`✅ Embedded ${results.length} symbols`);
        return results;
    }

    // ─────────────────────────────────────────────────────────────
    // EMBED A SINGLE TEXT (for query-time search)
    // ─────────────────────────────────────────────────────────────
    async embedText(text: string): Promise<number[]> {
        const response = await this.client.embeddings.generate({
            requestBody: {
                model: this.model,
                input: text.slice(0, 8000),
            }
        });

        if (typeof response === 'string' || !response.data) {
            throw new Error("Invalid response from OpenRouter");
        }

        return response.data[0].embedding as number[];
    }

    async jinaEmbedText(text: string): Promise<number[]> {

        const payload = {
            model: "jina-embeddings-v5-text-small",
            task: "retrieval.query",
            normalized: true,
            input: [text.slice(0, 8000)]
        };

        const response = await fetch("https://api.jina.ai/v1/embeddings", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${process.env.JINA_API_KEY}`,
            },
            body: JSON.stringify(payload)
        });

        const data = await response.json();

        if (!data || !data.data || !data.data[0]?.embedding) {
            throw new Error("Invalid response from Jina");
        }

        return data.data[0].embedding as number[];
    }

    // ─────────────────────────────────────────────────────────────
    // PRIVATE
    // ─────────────────────────────────────────────────────────────
    private async embedBatch(ids: string[], texts: string[]): Promise<EmbeddingResult[]> {
        const MAX_RETRIES = 3;
        let lastError: any;

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                const response = await this.client.embeddings.generate({
                    requestBody: {
                        model: this.model,
                        input: texts.map(t => t.slice(0, 8000)),
                    }
                });

                if (typeof response === 'string' || !response.data) {
                    throw new Error("Invalid response from OpenRouter");
                }

                return response.data.map((item, i) => ({
                    id: ids[i],
                    vector: item.embedding as number[],
                }));
            } catch (err) {
                lastError = err;
                const isRateLimit = err.status === 429;
                const waitMs = isRateLimit ? 60_000 : 2_000 * attempt;
                this.logger.warn(`Embed batch failed (attempt ${attempt}/${MAX_RETRIES}): ${err.message}. Waiting ${waitMs}ms`);
                await this.sleep(waitMs);
            }
        }

        this.logger.error(`Embed batch permanently failed: ${lastError?.message}`);
        return []; // Don't crash the whole indexing job
    }

    /**
     * Build the text representation of a symbol for embedding.
     * This is what gets embedded — richer context = better search quality.
     */
    private symbolToText(sym: SymbolNode): string {
        const parts = [
            `// File: ${sym.filePath}`,
            sym.docComment || '',
            sym.signature,
            sym.kind === 'function' || sym.kind === 'method'
                ? sym.bodyText.slice(0, 800)   // include body for functions
                : sym.bodyText.slice(0, 300),  // less for types/interfaces
        ].filter(Boolean);

        return parts.join('\n');
    }

    private symbolToSemanticText(sym: SymbolNode, graph): string {
        const relations = graph?.getOutgoing(sym.id) || [];

        const calls = relations
            .filter(r => r.type === "CALLS")
            .map(r => r.to)
            .join(", ");

        const imports = relations
            .filter(r => r.type === "IMPORTS")
            .map(r => r.to)
            .join(", ");

        const base = [
            `Symbol ${sym.name} of type ${sym.kind}`,
            `Defined in file ${sym.filePath}`,
        ];

        if (sym.docComment) {
            base.push(`Documentation: ${sym.docComment}`);
        }

        if (calls) {
            base.push(`Calls: ${calls}`);
        }

        if (imports) {
            base.push(`Uses imports: ${imports}`);
        }

        if (sym.kind === "function" || sym.kind === "method") {
            base.push("Purpose: Performs business or operational logic");
        }

        if (sym.kind === "import") {
            base.push("Purpose: Imports external dependency");
        }

        if (sym.kind === "class") {
            base.push("Purpose: Encapsulates related functionality");
        }

        return base.join("\n");
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    private async jinaEmbedBatch(ids: string[], texts: string[]): Promise<EmbeddingResult[]> {
        const MAX_RETRIES = 3;
        let lastError: any;

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                const response = await fetch("https://api.jina.ai/v1/embeddings", {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        "Authorization": `Bearer ${process.env.JINA_API_KEY}`
                    },
                    body: JSON.stringify({
                        model: "jina-embeddings-v5-text-small",
                        task: "retrieval.passage",   // important for code indexing
                        normalized: true,
                        input: texts.map(t => t.slice(0, 8000))
                    })
                });

                if (!response.ok) {
                    throw new Error(`Jina API error: ${response.status} ${await response.text()}`);
                }

                const json = await response.json();

                return json.data.map((item: any, i: number) => ({
                    id: ids[i],
                    vector: item.embedding
                }));

            } catch (err) {
                lastError = err;
                const waitMs = 2000 * attempt;
                this.logger.warn(`Jina embed failed (attempt ${attempt}/${MAX_RETRIES}): ${err.message}. Waiting ${waitMs}ms`);
                await this.sleep(waitMs);
            }
        }

        this.logger.error(`Jina embed permanently failed: ${lastError?.message}`);
        return [];
    }
}