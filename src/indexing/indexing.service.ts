import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { glob } from 'glob';
import { AstParserService } from './ast_parser.service';
import { JsonStoreService, SymbolNode, Edge } from './json.store';
import { EmbeddingsService } from './embeddings.service';
import { QdrantService } from './qdrant.service';

export interface IndexReport {
    workspaceRoot: string;
    storeFile: string;
    filesFound: number;
    filesParsed: number;
    symbolsExtracted: number;
    symbolsEmbedded: number;
    edgesCreated: {
        contains: number;
        calls: number;
        childOf: number;
        imports: number;
        inheritance: number;
    };
    parseErrors: string[];
    durationMs: number;
}

@Injectable()
export class IndexingService {
    private readonly logger = new Logger(IndexingService.name);

    constructor(
        private config: ConfigService,
        private parser: AstParserService,
        private store: JsonStoreService,
        private embeddings: EmbeddingsService,
        private qdrant: QdrantService,
    ) { }

    async indexWorkspace(): Promise<IndexReport> {
        const workspaceRoot = path.resolve(this.config.get('WORKSPACE_ROOT', './workspace'));
        const startMs = Date.now();
        this.logger.log(`\n🚀 Starting AST indexing for: ${workspaceRoot}\n`);

        const files = await this.discoverFiles(workspaceRoot);
        this.logger.log(`📂 Found ${files.length} files`);

        const report: IndexReport = {
            workspaceRoot,
            storeFile: this.config.get('STORE_DIR', './data') + '/graph.json',
            filesFound: files.length,
            filesParsed: 0,
            symbolsExtracted: 0,
            symbolsEmbedded: 0,
            edgesCreated: { contains: 0, calls: 0, childOf: 0, imports: 0, inheritance: 0 },
            parseErrors: [],
            durationMs: 0,
        };

        const allSymbols: SymbolNode[] = [];

        for (let i = 0; i < files.length; i++) {
            const relPath = files[i];
            const absPath = path.join(workspaceRoot, relPath);
            this.logger.log(`[${i + 1}/${files.length}] Parsing: ${relPath}`);

            try {
                const source = fs.readFileSync(absPath, 'utf-8');
                const parsed = this.parser.parse(relPath, source);
                console.log("Parsed : ", parsed)
                report.filesParsed++;

                this.store.upsertFile({
                    id: relPath, path: relPath,
                    language: parsed.language, linesOfCode: parsed.linesOfCode,
                });

                if (!parsed.symbols.length) continue;

                this.store.upsertSymbols(parsed.symbols);
                report.symbolsExtracted += parsed.symbols.length;
                allSymbols.push(...parsed.symbols);

                this.store.linkFileToSymbols(relPath, parsed.symbols.map(s => s.id));
                report.edgesCreated.contains += parsed.symbols.length;

                if (parsed.callEdges.length) {
                    this.store.linkCalls(parsed.callEdges);
                    report.edgesCreated.calls += parsed.callEdges.length;
                }
                if (parsed.childEdges.length) {
                    this.store.linkChildOf(parsed.childEdges);
                    report.edgesCreated.childOf += parsed.childEdges.length;
                }
                if (parsed.importEdges.length) {
                    this.store.linkImports(parsed.importEdges);
                    report.edgesCreated.imports += parsed.importEdges.length;
                }
                if (parsed.inheritanceEdges.length) {
                    this.store.linkInheritance(parsed.inheritanceEdges);
                    report.edgesCreated.inheritance += parsed.inheritanceEdges.length;
                }

                this.logger.log(
                    `  ✅ ${parsed.symbols.length} symbols | ` +
                    `${parsed.callEdges.length} calls | ` +
                    `${parsed.childEdges.length} child | ` +
                    `${parsed.inheritanceEdges.length} inheritance`,
                );
            } catch (err) {
                const msg = `❌ ${relPath}: ${err.message}`;
                report.parseErrors.push(msg);
                this.logger.error(msg);
            }
        }

        this.logger.log(`\n🧠 Step 4: Embedding ${allSymbols.length} symbols...`);
        const embeddingResults = await this.embeddings.embedSymbols(allSymbols);

        if (embeddingResults.length) {
            // this.store.setSymbolEmbeddings(embeddingResults);
            // report.symbolsEmbedded = embeddingResults.length;
            // this.logger.log(`✅ Stored ${embeddingResults.length} embedding vectors`);

            if (this.qdrant.isEnabled()) {
                // await this.qdrant.recreateCollection();
                await this.qdrant.upsertEmbeddings(embeddingResults, (id) => this.store.getSymbol(id));
            }
        }

        this.store.save();
        this.logger.log(`💾 Saved graph.json`);

        report.durationMs = Date.now() - startMs;
        this.logger.log(`
╔══════════════════════════════════════════════════════╗
║  AST INDEXING COMPLETE                               ║
╠══════════════════════════════════════════════════════╣
║  Files parsed     : ${String(report.filesParsed).padEnd(31)}║
║  Symbols          : ${String(report.symbolsExtracted).padEnd(31)}║
║  Embeddings       : ${String(report.symbolsEmbedded).padEnd(31)}║
║  CONTAINS edges   : ${String(report.edgesCreated.contains).padEnd(31)}║
║  CALLS edges      : ${String(report.edgesCreated.calls).padEnd(31)}║
║  CHILD_OF edges   : ${String(report.edgesCreated.childOf).padEnd(31)}║
║  IMPORTS edges    : ${String(report.edgesCreated.imports).padEnd(31)}║
║  EXTENDS/IMPL     : ${String(report.edgesCreated.inheritance).padEnd(31)}║
║  Errors           : ${String(report.parseErrors.length).padEnd(31)}║
║  Duration         : ${(report.durationMs / 1000).toFixed(1).padEnd(28)} s ║
╚════════════════════════════════════════════════════╝
    `);

        return report;
    }

    async indexFile(relPath: string): Promise<{
        symbols: number;
        embedded: number;
        edges: Record<string, number>;
    }> {
        const workspaceRoot = path.resolve(this.config.get('WORKSPACE_ROOT', './workspace'));
        const source = fs.readFileSync(path.join(workspaceRoot, relPath), 'utf-8');
        const parsed = this.parser.parse(relPath, source);

        const existingSymbolIds = this.store.getSymbolsByFile(relPath).map((s) => s.id);
        this.store.removeFile(relPath);
        if (this.qdrant.isEnabled() && existingSymbolIds.length) {
            await this.qdrant.deletePoints(existingSymbolIds);
        }
        this.store.upsertFile({ id: relPath, path: relPath, language: parsed.language, linesOfCode: parsed.linesOfCode });
        this.store.upsertSymbols(parsed.symbols);
        this.store.linkFileToSymbols(relPath, parsed.symbols.map(s => s.id));
        if (parsed.callEdges.length) this.store.linkCalls(parsed.callEdges);
        if (parsed.childEdges.length) this.store.linkChildOf(parsed.childEdges);
        if (parsed.importEdges.length) this.store.linkImports(parsed.importEdges);
        if (parsed.inheritanceEdges.length) this.store.linkInheritance(parsed.inheritanceEdges);

        const embResults = await this.embeddings.embedSymbols(parsed.symbols);
        if (embResults.length) {
            this.store.setSymbolEmbeddings(embResults);
            if (this.qdrant.isEnabled()) {
                await this.qdrant.upsertEmbeddings(embResults, (id) => this.store.getSymbol(id));
            }
        }

        this.store.save();

        return {
            symbols: parsed.symbols.length,
            embedded: embResults.length,
            edges: {
                contains: parsed.symbols.length,
                calls: parsed.callEdges.length,
                childOf: parsed.childEdges.length,
                imports: parsed.importEdges.length,
                inheritance: parsed.inheritanceEdges.length,
            },
        };
    }

    /** Run semantic search then traverse the graph from each result node. */
    async traverseSearchResults(
        query: string,
        topK = 10,
        options?: { depth?: number },
    ): Promise<{
        roots: Array<SymbolNode & { score: number }>;
        nodes: Array<SymbolNode & { score?: number }>;
        edges: Edge[];
        relationshipContext: string;
    }> {
        const roots = await this.semanticSearch(query, topK);
        const depth = options?.depth ?? 1;

        const nodeMap = new Map<string, SymbolNode & { score?: number }>();
        for (const r of roots) {
            nodeMap.set(r.id, { ...r, score: r.score });
        }

        let frontier = new Set(nodeMap.keys());
        const edgeKeyToEdge = new Map<string, Edge>();

        for (let d = 0; d < depth; d++) {
            const frontierEdges = this.store.getEdgesForSymbols(frontier);
            for (const e of frontierEdges) {
                const key = `${e.from}\0${e.to}\0${e.type}`;
                if (!edgeKeyToEdge.has(key)) edgeKeyToEdge.set(key, e);
            }
            const next = this.store.getNeighborSymbolIds(frontier, frontierEdges);
            for (const id of next) {
                if (!nodeMap.has(id)) {
                    const sym = this.store.getSymbol(id);
                    if (sym) nodeMap.set(id, sym);
                }
            }
            frontier = next;
        }

        const nodes = [...nodeMap.values()];
        const edges = [...edgeKeyToEdge.values()];
        const relationshipContext = this.buildKnowledgeGraphRelationshipContext(nodes, edges);

        return {
            roots,
            nodes,
            edges,
            relationshipContext,
        };
    }

    /**
     * Builds a Knowledge graph Relationship context from nodes and edges
     * (e.g. from traverseSearchResults). Produces a structured textual representation
     * suitable for LLM context or understanding code structure.
     */
    buildKnowledgeGraphRelationshipContext(
        nodes: Array<SymbolNode & { score?: number }>,
        edges: Edge[],
    ): string {
        const nodeById = new Map(nodes.map((n) => [n.id, n]));
        const lines: string[] = [];

        lines.push('## Knowledge Graph — Nodes');
        lines.push('');
        for (const node of nodes) {
            const scoreStr = node.score != null ? ` (relevance: ${node.score.toFixed(3)})` : '';
            const loc = `${node.filePath}:${node.startLine}-${node.endLine}`;
            lines.push(`- **${node.name}** [${node.kind}]${scoreStr}`);
            lines.push(`  - Location: ${loc}`);
            if (node.signature) lines.push(`  - Signature: \`${node.signature}\``);
            if (node.docComment?.trim()) lines.push(`  - Docs: ${node.docComment.trim().slice(0, 200)}${node.docComment.length > 200 ? '...' : ''}`);
            lines.push('');
        }

        lines.push('## Knowledge Graph — Relationships');
        lines.push('');
        const byType = edges.reduce((acc, e) => {
            if (!acc[e.type]) acc[e.type] = [];
            acc[e.type].push(e);
            return acc;
        }, {} as Record<string, Edge[]>);

        const relLabels: Record<string, string> = {
            CONTAINS: 'contains',
            CALLS: 'calls',
            CHILD_OF: 'is child of',
            IMPORTS_FROM: 'imports from',
            EXTENDS: 'extends',
            IMPLEMENTS: 'implements',
        };

        for (const type of Object.keys(byType).sort()) {
            const label = relLabels[type as keyof typeof relLabels] ?? type;
            lines.push(`### ${type}`);
            for (const e of byType[type]) {
                const fromNode = nodeById.get(e.from);
                const toNode = nodeById.get(e.to);
                const fromName = fromNode?.name ?? e.from;
                const toName = toNode?.name ?? e.to;
                lines.push(`- \`${fromName}\` ${label} \`${toName}\``);
            }
            lines.push('');
        }

        console.log(lines.join('\n').trimEnd());

        return lines.join('\n').trimEnd();
    }

    async semanticSearch(query: string, topK = 10): Promise<any[]> {
        const vector = await this.embeddings.jinaEmbedText(query);

        if (this.qdrant.isEnabled()) {
            const results = await this.qdrant.search(vector, topK);
            return results
                .map((r) => {
                    const sym = this.store.getSymbol(r.id);
                    if (!sym) return null;
                    return { ...sym, score: r.score };
                })
                .filter((s): s is SymbolNode & { score: number } => s !== null);
        }

        return this.store.vectorSearch(vector, topK);
    }

    // ─────────────────────────────────────────────────────────────
    // FILE DISCOVERY
    // ─────────────────────────────────────────────────────────────
    private async discoverFiles(workspaceRoot: string): Promise<string[]> {
        const includePatterns = this.config
            .get('INCLUDE_PATTERNS', '**/*.ts,**/*.tsx,**/*.js,**/*.jsx,**/*.css,**/*.html')
            .split(',');

        const excludePatterns = this.config
            .get('EXCLUDE_PATTERNS', '**/node_modules/**,**/dist/**,**/.git/**,**/build/**')
            .split(',');

        const allFiles: string[] = [];
        for (const pattern of includePatterns) {
            const files = await glob(pattern, {
                cwd: workspaceRoot,
                ignore: excludePatterns,
                nodir: true,
            });
            allFiles.push(...files);
        }

        return [...new Set(allFiles)].sort();
    }
}