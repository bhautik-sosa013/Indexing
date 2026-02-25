import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { glob } from 'glob';
import { AstParserService } from './ast_parser.service';
import { SymbolNode } from 'src/indexing/neo4j.service'
import { EmbeddingsService } from './embeddings.service';

export interface IndexReport {
    workspaceRoot: string;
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
        // private neo4j: Neo4jService,
        private embeddings: EmbeddingsService,
    ) { }

    // ─────────────────────────────────────────────────────────────────────
    //  FULL PIPELINE:  discover → parse AST → graph → embed
    // ─────────────────────────────────────────────────────────────────────
    async indexWorkspace(): Promise<IndexReport> {
        const workspaceRoot = path.resolve(
            this.config.get('WORKSPACE_ROOT', './workspace'),
        );
        const startMs = Date.now();
        this.logger.log(`\n🚀 Starting AST indexing for: ${workspaceRoot}\n`);

        // ── Step 0: discover files ────────────────────────────────
        const files = await this.discoverFiles(workspaceRoot);
        this.logger.log(`📂 Found ${files.length} files`);

        const report: IndexReport = {
            workspaceRoot,
            filesFound: files.length,
            filesParsed: 0,
            symbolsExtracted: 0,
            symbolsEmbedded: 0,
            edgesCreated: { contains: 0, calls: 0, childOf: 0, imports: 0, inheritance: 0 },
            parseErrors: [],
            durationMs: 0,
        };

        // Accumulate all symbols for batch embedding
        const allSymbols: SymbolNode[] = [];

        // ── Step 1-3 per file: parse AST → store nodes + edges ───
        for (let i = 0; i < files.length; i++) {
            const relPath = files[i];
            const absPath = path.join(workspaceRoot, relPath);
            this.logger.log(`[${i + 1}/${files.length}] Parsing: ${relPath}`);

            try {
                const source = fs.readFileSync(absPath, 'utf-8');

                // ── Step 1: Parse AST ─────────────────────────────────
                const parsed = this.parser.parse(relPath, source);
                report.filesParsed++;

                // ── Step 2: Store File node ───────────────────────────
                // await this.neo4j.upsertFile({
                //     id: relPath,
                //     path: relPath,
                //     language: parsed.language,
                //     linesOfCode: parsed.linesOfCode,
                // });

                if (!parsed.symbols.length) continue;

                // ── Step 3a: Store Symbol nodes (batch) ───────────────
                // await this.neo4j.upsertSymbols(parsed.symbols);
                report.symbolsExtracted += parsed.symbols.length;
                allSymbols.push(...parsed.symbols);

                // ── Step 3b: Create edges ─────────────────────────────

                // (File)-[:CONTAINS]->(Symbol) for top-level symbols
                const symbolIds = parsed.symbols.map(s => s.id);
                // await this.neo4j.linkFileToSymbols(relPath, symbolIds);
                report.edgesCreated.contains += symbolIds.length;

                // (Symbol)-[:CALLS]->(Symbol)
                if (parsed.callEdges.length) {
                    // await this.neo4j.linkCalls(parsed.callEdges);
                    report.edgesCreated.calls += parsed.callEdges.length;
                }

                // (Symbol)-[:CHILD_OF]->(Symbol)  — methods inside classes etc
                if (parsed.childEdges.length) {
                    // await this.neo4j.linkChildOf(parsed.childEdges);
                    report.edgesCreated.childOf += parsed.childEdges.length;
                }

                // (Symbol)-[:IMPORTS_FROM]->(File)
                if (parsed.importEdges.length) {
                    // await this.neo4j.linkImports(parsed.importEdges);
                    report.edgesCreated.imports += parsed.importEdges.length;
                }

                // (Symbol)-[:EXTENDS / IMPLEMENTS]->(Symbol)
                if (parsed.inheritanceEdges.length) {
                    // await this.neo4j.linkInheritance(parsed.inheritanceEdges);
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

        // ── Step 4: Batch embed all symbols → store vectors in Neo4j ─
        this.logger.log(`\n🧠 Step 4: Embedding ${allSymbols.length} symbols...`);
        // const embeddingResults = await this.embeddings.embedSymbols(allSymbols);

        // if (embeddingResults.length) {
        //     // await this.neo4j.setSymbolEmbeddings(embeddingResults);
        //     report.symbolsEmbedded = embeddingResults.length;
        //     this.logger.log(`✅ Stored ${embeddingResults.length} embedding vectors in Neo4j`);
        // }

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
║  Duration         : ${(report.durationMs / 1000).toFixed(1).padEnd(28)}s ║
╚══════════════════════════════════════════════════════╝
    `);

        fs.writeFileSync('report.json', JSON.stringify(allSymbols, null, 2));

        return report;
    }

    // ─────────────────────────────────────────────────────────────
    // INDEX SINGLE FILE (for incremental updates)
    // ─────────────────────────────────────────────────────────────
    async indexFile(relPath: string): Promise<{
        symbols: number;
        embedded: number;
        edges: Record<string, number>;
    }> {
        const workspaceRoot = path.resolve(this.config.get('WORKSPACE_ROOT', './workspace'));
        const absPath = path.join(workspaceRoot, relPath);
        const source = fs.readFileSync(absPath, 'utf-8');

        const parsed = this.parser.parse(relPath, source);

        // await this.neo4j.upsertFile({
        //     id: relPath, path: relPath,
        //     language: parsed.language, linesOfCode: parsed.linesOfCode,
        // });

        // await this.neo4j.upsertSymbols(parsed.symbols);
        // await this.neo4j.linkFileToSymbols(relPath, parsed.symbols.map(s => s.id));
        // if (parsed.callEdges.length) await this.neo4j.linkCalls(parsed.callEdges);
        // if (parsed.childEdges.length) await this.neo4j.linkChildOf(parsed.childEdges);
        // if (parsed.importEdges.length) await this.neo4j.linkImports(parsed.importEdges);
        // if (parsed.inheritanceEdges.length) await this.neo4j.linkInheritance(parsed.inheritanceEdges);

        // Embed this file's symbols
        const embResults = await this.embeddings.embedSymbols(parsed.symbols);
        // if (embResults.length) await this.neo4j.setSymbolEmbeddings(embResults);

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

    // ─────────────────────────────────────────────────────────────
    // SEMANTIC SEARCH — embed query → Neo4j vector search
    // ─────────────────────────────────────────────────────────────
    // async semanticSearch(query: string, topK = 10): Promise<any[]> {
    //     const vector = await this.embeddings.embedText(query);
    //     return this.neo4j.vectorSearch(vector, topK);
    // }

    // ─────────────────────────────────────────────────────────────
    // FILE DISCOVERY
    // ─────────────────────────────────────────────────────────────
    private async discoverFiles(workspaceRoot: string): Promise<string[]> {
        const includePatterns = this.config
            .get('INCLUDE_PATTERNS', '**/*.ts,**/*.tsx,**/*.js,**/*.jsx')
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