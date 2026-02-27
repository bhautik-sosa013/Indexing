import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs';
import * as path from 'path';

// ─── Node and Edge types ─────────────────────────────────────────────────────

export interface FileNode {
    id: string;
    path: string;
    language: string;
    linesOfCode: number;
    indexedAt: string;
}

export interface SymbolNode {
    id: string;
    name: string;
    kind: string;
    filePath: string;
    startLine: number;
    endLine: number;
    language: string;
    startCol: number;
    signature: string;
    isExported: boolean;
    isAsync: boolean;
    docComment: string;
    bodyText: string;
    embedding?: number[];
    indexedAt?: string;
}

export interface Edge {
    from: string;   // source id
    to: string;     // target id  (symbolId or filePath)
    type: 'CONTAINS' | 'CALLS' | 'CHILD_OF' | 'IMPORTS_FROM' | 'EXTENDS' | 'IMPLEMENTS';
}

// ─── On-disk JSON shape ───────────────────────────────────────────────────────

interface GraphStore {
    files: Record<string, FileNode>;    // fileId   → FileNode
    symbols: Record<string, SymbolNode>;  // symbolId → SymbolNode
    edges: Edge[];
}

// ─────────────────────────────────────────────────────────────────────────────

@Injectable()
export class JsonStoreService implements OnModuleInit {
    private readonly logger = new Logger(JsonStoreService.name);
    private storePath: string;

    private store: GraphStore = { files: {}, symbols: {}, edges: [] };

    constructor(private config: ConfigService) { }

    onModuleInit() {
        const dir = this.config.get('STORE_DIR', './data');
        this.storePath = path.resolve(dir, 'graph.json');
        fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
        this.load();
        this.logger.log(`✅ JSON store ready at ${this.storePath}`);
    }

    // ─── Persistence ─────────────────────────────────────────────────────────

    private load() {
        if (fs.existsSync(this.storePath)) {
            try {
                const raw = fs.readFileSync(this.storePath, 'utf-8');
                this.store = JSON.parse(raw);
                this.logger.log(
                    `📂 Loaded graph: ${Object.keys(this.store.files).length} files, ` +
                    `${Object.keys(this.store.symbols).length} symbols, ` +
                    `${this.store.edges.length} edges`,
                );
            } catch (e) {
                this.logger.warn(`Could not load graph.json (starting fresh): ${e.message}`);
                this.store = { files: {}, symbols: {}, edges: [] };
            }
        }
    }

    /** Write the entire graph to disk atomically (write → rename). */
    save() {
        const tmp = this.storePath + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), 'utf-8');
        fs.renameSync(tmp, this.storePath);
    }

    // ─── File nodes ──────────────────────────────────────────────────────────

    upsertFile(file: Omit<FileNode, 'indexedAt'>): void {
        this.store.files[file.id] = { ...file, indexedAt: new Date().toISOString() };
    }

    getFile(fileId: string): FileNode | undefined {
        return this.store.files[fileId];
    }

    getAllFiles(): FileNode[] {
        return Object.values(this.store.files);
    }

    // ─── Symbol nodes ────────────────────────────────────────────────────────

    upsertSymbols(symbols: Omit<SymbolNode, 'indexedAt'>[]): void {
        const now = new Date().toISOString();
        for (const s of symbols) {
            // Preserve existing embedding if symbol already present and new one not supplied
            const existing = this.store.symbols[s.id];
            this.store.symbols[s.id] = {
                ...s,
                embedding: s.embedding ?? existing?.embedding,
                indexedAt: now,
            };
        }
    }

    getSymbol(id: string): SymbolNode | undefined {
        return this.store.symbols[id];
    }

    getSymbolsByFile(filePath: string): SymbolNode[] {
        return Object.values(this.store.symbols).filter(s => s.filePath === filePath);
    }

    getAllSymbols(): SymbolNode[] {
        return Object.values(this.store.symbols);
    }

    /** Remove all symbols and edges for a file (for re-indexing). */
    removeFile(fileId: string): void {
        delete this.store.files[fileId];

        const symbolIds = new Set(
            Object.values(this.store.symbols)
                .filter(s => s.filePath === fileId)
                .map(s => s.id),
        );

        for (const id of symbolIds) delete this.store.symbols[id];

        this.store.edges = this.store.edges.filter(
            e => !symbolIds.has(e.from) && !symbolIds.has(e.to) && e.from !== fileId && e.to !== fileId,
        );
    }

    // ─── Embeddings ──────────────────────────────────────────────────────────

    setSymbolEmbeddings(embeddings: { id: string; vector: number[] }[]): void {
        for (const { id, vector } of embeddings) {
            if (this.store.symbols[id]) {
                this.store.symbols[id].embedding = vector;
            }
        }
    }

    // ─── Edges ───────────────────────────────────────────────────────────────

    private addEdge(edge: Edge): void {
        // Deduplicate: don't add the same edge twice
        const exists = this.store.edges.some(
            e => e.from === edge.from && e.to === edge.to && e.type === edge.type,
        );
        if (!exists) this.store.edges.push(edge);
    }

    linkFileToSymbols(fileId: string, symbolIds: string[]): void {
        for (const sid of symbolIds) {
            this.addEdge({ from: fileId, to: sid, type: 'CONTAINS' });
        }
    }

    linkCalls(edges: { fromId: string; toName: string }[]): void {
        // Resolve toName → symbol id (pick first match)
        const byName = new Map<string, string>();
        for (const sym of Object.values(this.store.symbols)) {
            if (!byName.has(sym.name)) byName.set(sym.name, sym.id);
        }

        for (const { fromId, toName } of edges) {
            const toId = byName.get(toName);
            if (toId && toId !== fromId) {
                this.addEdge({ from: fromId, to: toId, type: 'CALLS' });
            }
        }
    }

    linkChildOf(edges: { childId: string; parentId: string }[]): void {
        for (const { childId, parentId } of edges) {
            this.addEdge({ from: childId, to: parentId, type: 'CHILD_OF' });
        }
    }

    linkImports(edges: { symbolId: string; fromFileId: string; toFilePath: string }[]): void {
        for (const { symbolId, toFilePath } of edges) {
            this.addEdge({ from: symbolId, to: toFilePath, type: 'IMPORTS_FROM' });
        }
    }

    linkInheritance(edges: { childId: string; parentName: string; type: 'EXTENDS' | 'IMPLEMENTS' }[]): void {
        const byName = new Map<string, string>();
        for (const sym of Object.values(this.store.symbols)) {
            if (!byName.has(sym.name)) byName.set(sym.name, sym.id);
        }

        for (const { childId, parentName, type } of edges) {
            const parentId = byName.get(parentName);
            if (parentId) this.addEdge({ from: childId, to: parentId, type });
        }
    }

    // ─── Read / query ────────────────────────────────────────────────────────

    getStats(): Record<string, number> {
        const edgesByType = this.store.edges.reduce((acc, e) => {
            acc[e.type] = (acc[e.type] ?? 0) + 1;
            return acc;
        }, {} as Record<string, number>);

        const symbolsByKind = Object.values(this.store.symbols).reduce((acc, s) => {
            acc[s.kind] = (acc[s.kind] ?? 0) + 1;
            return acc;
        }, {} as Record<string, number>);

        return {
            files: Object.keys(this.store.files).length,
            symbols: Object.keys(this.store.symbols).length,
            edges: this.store.edges.length,
            ...edgesByType,
            ...symbolsByKind,
        };
    }

    getFileGraph(filePath: string): {
        file: FileNode;
        symbols: SymbolNode[];
        edges: Edge[];
    } | null {
        const file = this.store.files[filePath];
        if (!file) return null;

        const symbols = this.getSymbolsByFile(filePath);
        const symbolIds = new Set(symbols.map(s => s.id));

        const edges = this.store.edges.filter(
            e => (symbolIds.has(e.from) || symbolIds.has(e.to) || e.from === filePath),
        );

        return { file, symbols, edges };
    }

    /** Get all edges touching the given symbol IDs */
    getEdgesForSymbols(symbolIds: Set<string>): Edge[] {
        return this.store.edges.filter((e) => symbolIds.has(e.from) || symbolIds.has(e.to));
    }

    /** Get symbol IDs reachable from the given set via one hop (symbol-to-symbol edges only) */
    getNeighborSymbolIds(symbolIds: Set<string>, edges?: Edge[]): Set<string> {
        const es = edges ?? this.getEdgesForSymbols(symbolIds);
        const next = new Set<string>();
        for (const e of es) {
            if (symbolIds.has(e.from) && this.store.symbols[e.to]) next.add(e.to);
            if (symbolIds.has(e.to) && this.store.symbols[e.from]) next.add(e.from);
        }
        return next;
    }

    getCallGraph(symbolName: string): {
        symbol: SymbolNode;
        calls: SymbolNode[];
        calledBy: SymbolNode[];
    } | null {
        const symbol = Object.values(this.store.symbols).find(s => s.name === symbolName);
        if (!symbol) return null;

        const callsIds = new Set(this.store.edges.filter(e => e.from === symbol.id && e.type === 'CALLS').map(e => e.to));
        const calledByIds = new Set(this.store.edges.filter(e => e.to === symbol.id && e.type === 'CALLS').map(e => e.from));

        return {
            symbol,
            calls: [...callsIds].map(id => this.store.symbols[id]).filter(Boolean),
            calledBy: [...calledByIds].map(id => this.store.symbols[id]).filter(Boolean),
        };
    }

    /** Keyword search over name + signature + docComment. */
    keywordSearch(query: string, limit = 20): SymbolNode[] {
        const q = query.toLowerCase();
        return Object.values(this.store.symbols)
            .filter(s =>
                s.name.toLowerCase().includes(q) ||
                s.signature.toLowerCase().includes(q) ||
                s.docComment?.toLowerCase().includes(q),
            )
            .slice(0, limit);
    }

    /**
     * Cosine similarity vector search — done in-process over all symbols
     * that have embeddings. Fast enough for tens of thousands of symbols.
     */
    vectorSearch(queryVector: number[], topK = 10): Array<SymbolNode & { score: number }> {
        const queryNorm = this.norm(queryVector);
        if (queryNorm === 0) return [];

        const scored: Array<SymbolNode & { score: number }> = [];

        for (const sym of Object.values(this.store.symbols)) {
            if (!sym.embedding?.length) continue;
            const score = this.cosineSimilarity(queryVector, sym.embedding, queryNorm);
            if (score > 0.3) scored.push({ ...sym, score });
        }

        console.log(scored.length)

        return scored
            .sort((a, b) => b.score - a.score)
            .slice(0, topK);
    }

    clearGraph(): void {
        this.store = { files: {}, symbols: {}, edges: [] };
        this.save();
        this.logger.warn('🗑️  Graph cleared');
    }

    // ─── Math helpers ─────────────────────────────────────────────────────────

    private cosineSimilarity(a: number[], b: number[], normA?: number): number {
        let dot = 0;
        let normB = 0;
        const len = Math.min(a.length, b.length);
        for (let i = 0; i < len; i++) {
            dot += a[i] * b[i];
            normB += b[i] * b[i];
        }
        const denom = (normA ?? this.norm(a)) * Math.sqrt(normB);
        return denom === 0 ? 0 : dot / denom;
    }

    private norm(v: number[]): number {
        let s = 0;
        for (const x of v) s += x * x;
        return Math.sqrt(s);
    }
}