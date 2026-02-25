import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import { SymbolNode } from 'src/indexing/neo4j.service';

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
    private client: OpenAI;
    private model: string;

    // OpenAI allows 2048 inputs per batch, but we keep smaller for safety
    private readonly BATCH_SIZE = 100;

    constructor(private config: ConfigService) {
        this.client = new OpenAI({ apiKey: this.config.get('OPENAI_API_KEY') });
        this.model = this.config.get('OPENAI_EMBEDDING_MODEL', 'text-embedding-3-small');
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
            const batchResults = await this.embedBatch(batch.map(s => s.id), texts);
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
        const response = await this.client.embeddings.create({
            model: this.model,
            input: text.slice(0, 8000),
        });
        return response.data[0].embedding;
    }

    // ─────────────────────────────────────────────────────────────
    // PRIVATE
    // ─────────────────────────────────────────────────────────────
    private async embedBatch(ids: string[], texts: string[]): Promise<EmbeddingResult[]> {
        const MAX_RETRIES = 3;
        let lastError: any;

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                const response = await this.client.embeddings.create({
                    model: this.model,
                    input: texts.map(t => t.slice(0, 8000)),
                });

                return response.data.map((item, i) => ({
                    id: ids[i],
                    vector: item.embedding,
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

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}