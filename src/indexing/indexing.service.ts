import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';
import { glob } from 'glob';
import { AstParserService } from './ast_parser.service';
import { JsonStoreService, SymbolNode } from './json.store';
import { EmbeddingsService } from './embeddings.service';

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
            this.store.setSymbolEmbeddings(embeddingResults);
            report.symbolsEmbedded = embeddingResults.length;
            this.logger.log(`✅ Stored ${embeddingResults.length} embedding vectors`);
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
║  Duration         : ${(report.durationMs / 1000).toFixed(1).padEnd(28)}║
╚══════════════════════════════════════════════════════╝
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

        this.store.removeFile(relPath);
        this.store.upsertFile({ id: relPath, path: relPath, language: parsed.language, linesOfCode: parsed.linesOfCode });
        this.store.upsertSymbols(parsed.symbols);
        this.store.linkFileToSymbols(relPath, parsed.symbols.map(s => s.id));
        if (parsed.callEdges.length) this.store.linkCalls(parsed.callEdges);
        if (parsed.childEdges.length) this.store.linkChildOf(parsed.childEdges);
        if (parsed.importEdges.length) this.store.linkImports(parsed.importEdges);
        if (parsed.inheritanceEdges.length) this.store.linkInheritance(parsed.inheritanceEdges);

        const embResults = await this.embeddings.embedSymbols(parsed.symbols);
        if (embResults.length) this.store.setSymbolEmbeddings(embResults);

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

    async semanticSearch(query: string, topK = 10): Promise<any[]> {
        const vector = await this.embeddings.jinaEmbedText(query);
        // console.log("Query embedding generated...", vector)
        return this.store.vectorSearch(vector, topK);
    }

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