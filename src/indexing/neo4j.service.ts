import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import neo4j, { Driver, Session } from 'neo4j-driver';

// ─── Graph Node Shapes ──────────────────────────────────────────────────────

export interface FileNode {
    id: string;           // relative path, used as stable ID
    path: string;
    language: string;     // 'typescript' | 'javascript' | 'tsx' | 'jsx'
    linesOfCode: number;
    embedding?: number[]; // file-level embedding (from summary)
}

export interface SymbolNode {
    id: string;           // `${filePath}::${kind}::${name}::${line}`
    name: string;
    kind: string;         // function | class | method | interface | type | enum | variable | import
    filePath: string;
    startLine: number;
    endLine: number;
    startCol: number;
    signature: string;
    isExported: boolean;
    isAsync: boolean;
    docComment: string;
    bodyText: string;     // raw source of this symbol (for embedding)
    embedding?: number[];
}

// ─── Graph Edge Types ───────────────────────────────────────────────────────
//  (File)-[:CONTAINS]->(Symbol)
//  (Symbol)-[:CALLS]->(Symbol)
//  (Symbol)-[:IMPORTS_FROM]->(File)
//  (Symbol)-[:EXTENDS]->(Symbol)
//  (Symbol)-[:IMPLEMENTS]->(Symbol)
//  (Symbol)-[:CHILD_OF]->(Symbol)   method/property → parent class

@Injectable()
export class Neo4jService implements OnModuleInit, OnModuleDestroy {
    private driver: Driver;
    private readonly logger = new Logger(Neo4jService.name);

    constructor(private config: ConfigService) { }

    async onModuleInit() {
        const uri = this.config.get('NEO4J_URI', 'bolt://localhost:7687');
        const user = this.config.get('NEO4J_USERNAME', 'neo4j');
        const pass = this.config.get('NEO4J_PASSWORD', 'password');

        this.driver = neo4j.driver(uri, neo4j.auth.basic(user, pass));

        try {
            await this.driver.verifyConnectivity();
            this.logger.log(`✅ Neo4j connected: ${uri}`);
            await this.initSchema();
        } catch (e) {
            this.logger.error(`❌ Neo4j connection failed: ${e.message}`);
            throw e;
        }
    }

    async onModuleDestroy() {
        await this.driver?.close();
    }

    // ─────────────────────────────────────────────────────────────
    // SCHEMA — constraints + vector indexes
    // ─────────────────────────────────────────────────────────────
    private async initSchema() {
        const stmts = [
            // Uniqueness constraints
            `CREATE CONSTRAINT file_id   IF NOT EXISTS FOR (f:File)   REQUIRE f.id IS UNIQUE`,
            `CREATE CONSTRAINT symbol_id IF NOT EXISTS FOR (s:Symbol) REQUIRE s.id IS UNIQUE`,

            // Lookup indexes
            `CREATE INDEX symbol_name IF NOT EXISTS FOR (s:Symbol) ON (s.name)`,
            `CREATE INDEX symbol_kind IF NOT EXISTS FOR (s:Symbol) ON (s.kind)`,
            `CREATE INDEX symbol_file IF NOT EXISTS FOR (s:Symbol) ON (s.filePath)`,

            // Full-text index for keyword search
            `CREATE FULLTEXT INDEX symbol_fts IF NOT EXISTS FOR (s:Symbol) ON EACH [s.name, s.signature, s.docComment]`,

            // Vector index for embeddings (Neo4j 5.15+ supports native vector index)
            // If your Neo4j version doesn't support this, comment it out — embeddings still stored as property
            `CREATE VECTOR INDEX symbol_embedding IF NOT EXISTS FOR (s:Symbol) ON (s.embedding)
       OPTIONS { indexConfig: { \`vector.dimensions\`: 1536, \`vector.similarity_function\`: 'cosine' } }`,
        ];

        const session = this.driver.session();
        try {
            for (const stmt of stmts) {
                try {
                    await session.run(stmt);
                } catch (e) {
                    // Schema already exists — fine
                    if (!e.message.includes('already exists') && !e.message.includes('EquivalentSchemaRuleAlreadyExists')) {
                        this.logger.warn(`Schema warning: ${e.message.split('\n')[0]}`);
                    }
                }
            }
            this.logger.log('✅ Neo4j schema initialized');
        } finally {
            await session.close();
        }
    }

    // ─────────────────────────────────────────────────────────────
    // FILE NODE
    // ─────────────────────────────────────────────────────────────
    async upsertFile(file: FileNode): Promise<void> {
        await this.run(`
      MERGE (f:File { id: $id })
      SET f += {
        path:        $path,
        language:    $language,
        linesOfCode: $linesOfCode,
        indexedAt:   datetime()
      }
    `, file);
    }

    async setFileEmbedding(fileId: string, embedding: number[]): Promise<void> {
        await this.run(
            `MATCH (f:File { id: $fileId }) SET f.embedding = $embedding`,
            { fileId, embedding },
        );
    }

    // ─────────────────────────────────────────────────────────────
    // SYMBOL NODE — batch upsert (transactional)
    // ─────────────────────────────────────────────────────────────
    async upsertSymbols(symbols: SymbolNode[]): Promise<void> {
        if (!symbols.length) return;

        // UNWIND batch — much faster than N individual queries
        await this.run(`
      UNWIND $symbols AS s
      MERGE (node:Symbol { id: s.id })
      SET node += {
        name:       s.name,
        kind:       s.kind,
        filePath:   s.filePath,
        startLine:  s.startLine,
        endLine:    s.endLine,
        startCol:   s.startCol,
        signature:  s.signature,
        isExported: s.isExported,
        isAsync:    s.isAsync,
        docComment: s.docComment,
        bodyText:   s.bodyText,
        indexedAt:  datetime()
      }
    `, { symbols });
    }

    // ─────────────────────────────────────────────────────────────
    // EDGES
    // ─────────────────────────────────────────────────────────────

    /** (File)-[:CONTAINS]->(Symbol) */
    async linkFileToSymbols(fileId: string, symbolIds: string[]): Promise<void> {
        if (!symbolIds.length) return;
        await this.run(`
      MATCH (f:File { id: $fileId })
      UNWIND $symbolIds AS sid
      MATCH (s:Symbol { id: sid })
      MERGE (f)-[:CONTAINS]->(s)
    `, { fileId, symbolIds });
    }

    /** (Symbol)-[:CALLS]->(Symbol) — from extracted call references */
    async linkCalls(edges: { fromId: string; toName: string }[]): Promise<void> {
        if (!edges.length) return;
        // We link by name because the callee might be in another file
        await this.run(`
      UNWIND $edges AS e
      MATCH (caller:Symbol { id: e.fromId })
      MATCH (callee:Symbol { name: e.toName })
      WHERE caller.id <> callee.id
      MERGE (caller)-[:CALLS]->(callee)
    `, { edges });
    }

    /** (Symbol)-[:CHILD_OF]->(Symbol) — method/property inside a class */
    async linkChildOf(edges: { childId: string; parentId: string }[]): Promise<void> {
        if (!edges.length) return;
        await this.run(`
      UNWIND $edges AS e
      MATCH (child:Symbol  { id: e.childId })
      MATCH (parent:Symbol { id: e.parentId })
      MERGE (child)-[:CHILD_OF]->(parent)
    `, { edges });
    }

    /** (Symbol)-[:IMPORTS_FROM]->(File) */
    async linkImports(edges: { symbolId: string; fromFileId: string; toFilePath: string }[]): Promise<void> {
        if (!edges.length) return;
        await this.run(`
      UNWIND $edges AS e
      MATCH (s:Symbol { id: e.symbolId })
      MERGE (target:File { id: e.toFilePath })
        ON CREATE SET target.path = e.toFilePath, target.language = 'unknown', target.linesOfCode = 0
      MERGE (s)-[:IMPORTS_FROM]->(target)
    `, { edges });
    }

    /** (Symbol)-[:EXTENDS]->(Symbol) or (Symbol)-[:IMPLEMENTS]->(Symbol) */
    async linkInheritance(edges: { childId: string; parentName: string; type: 'EXTENDS' | 'IMPLEMENTS' }[]): Promise<void> {
        if (!edges.length) return;
        // EXTENDS
        const extendsEdges = edges.filter(e => e.type === 'EXTENDS');
        const implementsEdges = edges.filter(e => e.type === 'IMPLEMENTS');

        if (extendsEdges.length) {
            await this.run(`
        UNWIND $edges AS e
        MATCH (child:Symbol { id: e.childId })
        MATCH (parent:Symbol { name: e.parentName, kind: 'class' })
        MERGE (child)-[:EXTENDS]->(parent)
      `, { edges: extendsEdges });
        }

        if (implementsEdges.length) {
            await this.run(`
        UNWIND $edges AS e
        MATCH (child:Symbol { id: e.childId })
        MATCH (parent:Symbol { name: e.parentName })
        WHERE parent.kind IN ['interface', 'type']
        MERGE (child)-[:IMPLEMENTS]->(parent)
      `, { edges: implementsEdges });
        }
    }

    // ─────────────────────────────────────────────────────────────
    // EMBEDDING STORAGE — store vector on existing Symbol/File nodes
    // ─────────────────────────────────────────────────────────────
    async setSymbolEmbeddings(embeddings: { id: string; vector: number[] }[]): Promise<void> {
        if (!embeddings.length) return;
        await this.run(`
      UNWIND $embeddings AS e
      MATCH (s:Symbol { id: e.id })
      SET s.embedding = e.vector
    `, { embeddings });
    }

    // ─────────────────────────────────────────────────────────────
    // VECTOR SEARCH — native Neo4j 5.15+ vector similarity search
    // ─────────────────────────────────────────────────────────────
    async vectorSearch(queryVector: number[], topK = 10): Promise<any[]> {
        const result = await this.run(`
      CALL db.index.vector.queryNodes('symbol_embedding', $topK, $queryVector)
      YIELD node AS s, score
      RETURN s.id AS id, s.name AS name, s.kind AS kind,
             s.filePath AS filePath, s.signature AS signature,
             s.startLine AS startLine, score
      ORDER BY score DESC
    `, { topK, queryVector });

        return result.records.map(r => ({
            id: r.get('id'),
            name: r.get('name'),
            kind: r.get('kind'),
            filePath: r.get('filePath'),
            signature: r.get('signature'),
            startLine: r.get('startLine'),
            score: r.get('score'),
        }));
    }

    // ─────────────────────────────────────────────────────────────
    // READ — graph inspection queries
    // ─────────────────────────────────────────────────────────────

    async getStats(): Promise<Record<string, number>> {
        const result = await this.run(`
      MATCH (f:File)   WITH count(f) AS files
      MATCH (s:Symbol) WITH files, count(s) AS symbols
      OPTIONAL MATCH ()-[r:CALLS]->()       WITH files, symbols, count(r) AS calls
      OPTIONAL MATCH ()-[c:CONTAINS]->()    WITH files, symbols, calls, count(c) AS contains
      OPTIONAL MATCH ()-[i:IMPORTS_FROM]->() WITH files, symbols, calls, contains, count(i) AS imports
      RETURN files, symbols, calls, contains, imports
    `);
        const r = result.records[0];
        if (!r) return {};
        const toNum = (v: any) => typeof v?.toNumber === 'function' ? v.toNumber() : Number(v ?? 0);
        return {
            files: toNum(r.get('files')),
            symbols: toNum(r.get('symbols')),
            calls: toNum(r.get('calls')),
            contains: toNum(r.get('contains')),
            imports: toNum(r.get('imports')),
        };
    }

    async getSymbolsForFile(filePath: string): Promise<any[]> {
        const result = await this.run(
            `MATCH (s:Symbol { filePath: $filePath }) RETURN s ORDER BY s.startLine`,
            { filePath },
        );
        return result.records.map(r => r.get('s').properties);
    }

    async getCallGraph(symbolName: string): Promise<any> {
        const result = await this.run(`
      MATCH (s:Symbol { name: $name })
      OPTIONAL MATCH (s)-[:CALLS]->(callee:Symbol)
      OPTIONAL MATCH (caller:Symbol)-[:CALLS]->(s)
      RETURN s,
             collect(DISTINCT { id: callee.id, name: callee.name, kind: callee.kind, file: callee.filePath }) AS calls,
             collect(DISTINCT { id: caller.id, name: caller.name, kind: caller.kind, file: caller.filePath }) AS calledBy
    `, { name: symbolName });

        if (!result.records.length) return null;
        const r = result.records[0];
        return {
            symbol: r.get('s').properties,
            calls: r.get('calls').filter((c: any) => c.id),
            calledBy: r.get('calledBy').filter((c: any) => c.id),
        };
    }

    async getFileGraph(filePath: string): Promise<any> {
        const result = await this.run(`
      MATCH (f:File { id: $filePath })-[:CONTAINS]->(s:Symbol)
      OPTIONAL MATCH (s)-[:CALLS]->(callee:Symbol)
      OPTIONAL MATCH (s)-[:CHILD_OF]->(parent:Symbol)
      RETURN f,
             collect(DISTINCT s)      AS symbols,
             collect(DISTINCT { from: s.id, to: callee.id, type: 'CALLS' })     AS callEdges,
             collect(DISTINCT { from: s.id, to: parent.id, type: 'CHILD_OF' }) AS parentEdges
    `, { filePath });

        if (!result.records.length) return null;
        const r = result.records[0];
        return {
            file: r.get('f').properties,
            symbols: r.get('symbols').map((s: any) => s.properties),
            edges: [
                ...r.get('callEdges').filter((e: any) => e.from && e.to),
                ...r.get('parentEdges').filter((e: any) => e.from && e.to),
            ],
        };
    }

    async fullTextSearch(query: string, limit = 20): Promise<any[]> {
        const result = await this.run(`
      CALL db.index.fulltext.queryNodes('symbol_fts', $query)
      YIELD node AS s, score
      RETURN s.id AS id, s.name AS name, s.kind AS kind,
             s.filePath AS filePath, s.signature AS signature, score
      ORDER BY score DESC
      LIMIT $limit
    `, { query, limit });
        return result.records.map(r => ({
            id: r.get('id'), name: r.get('name'), kind: r.get('kind'),
            filePath: r.get('filePath'), signature: r.get('signature'), score: r.get('score'),
        }));
    }

    async clearGraph(): Promise<void> {
        await this.run(`MATCH (n) DETACH DELETE n`);
        this.logger.warn('🗑️  Graph cleared');
    }

    // ─────────────────────────────────────────────────────────────
    // LOW-LEVEL
    // ─────────────────────────────────────────────────────────────
    async run(cypher: string, params: Record<string, any> = {}) {
        const session: Session = this.driver.session();
        try {
            return await session.run(cypher, params);
        } finally {
            await session.close();
        }
    }
}