import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import { EmbeddingResult } from './embeddings.service';
import { SymbolNode } from './json.store';

/** Jina v5 small produces 1024-dimensional embeddings */
const VECTOR_SIZE = 1024;

/** Qdrant accepts only UUID or integer IDs; symbol IDs like "file::kind::name::line" are not valid. */
function symbolIdToUuid(symbolId: string): string {
    const hash = createHash('sha256').update(symbolId).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(12, 15)}-8${hash.slice(15, 18)}-${hash.slice(18, 30)}`;
}

export interface SymbolVectorPayload {
    symbolId: string;
    name: string;
    kind: string;
    filePath: string;
    signature?: string;
    docComment?: string;
    startLine?: number;
    endLine?: number;
}

export interface SymbolVectorPoint {
    id: string;
    vector: number[];
    payload: SymbolVectorPayload;
}

export interface VectorSearchResult {
    id: string; // symbol ID for store lookup
    score: number;
    payload: SymbolVectorPayload;
}

@Injectable()
export class QdrantService implements OnModuleInit {
    private readonly logger = new Logger(QdrantService.name);
    private client: QdrantClient | null = null;
    private collectionName: string;
    private enabled = false;

    constructor(private config: ConfigService) {
        this.collectionName = this.config.get('QDRANT_COLLECTION', 'code_symbols');
    }

    async onModuleInit() {
        const url = this.config.get('QDRANT_URL');
        const apiKey = this.config.get('QDRANT_API_KEY');

        if (!url) {
            this.logger.warn('QDRANT_URL not configured — Qdrant vector search disabled');
            return;
        }

        const isCloud = url.includes('cloud.qdrant.io');
        if (isCloud && !apiKey) {
            this.logger.warn('QDRANT_API_KEY required for Qdrant Cloud — vector search disabled');
            return;
        }

        try {
            this.client = new QdrantClient({
                url,
                apiKey: apiKey || undefined,
            });

            // Verify connection
            await this.client.getCollections();
            this.enabled = true;
            this.logger.log(`✅ Qdrant connected at ${url}`);
        } catch (err) {
            this.logger.warn(`Qdrant connection failed (${err.message}) — vector search will use JSON store fallback`);
        }
    }

    /** Check if Qdrant is available and enabled */
    isEnabled(): boolean {
        return this.enabled && this.client !== null;
    }

    /** Ensure the collection exists with the correct schema */
    async ensureCollection(): Promise<void> {
        if (!this.client) return;

        const exists = await this.client.collectionExists(this.collectionName);
        if (exists) {
            this.logger.debug(`Collection ${this.collectionName} already exists`);
            return;
        }

        await this.client.createCollection(this.collectionName, {
            vectors: {
                size: VECTOR_SIZE,
                distance: 'Cosine',
            },
        });
        this.logger.log(`Created Qdrant collection: ${this.collectionName}`);
    }

    /** Upsert embedding results with symbol metadata into Qdrant */
    async upsertEmbeddings(
        results: EmbeddingResult[],
        getSymbol: (id: string) => SymbolNode | undefined,
    ): Promise<number> {
        if (!this.client || !this.enabled) return 0;
        if (!results.length) return 0;

        await this.ensureCollection();

        const points: Array<{ qdrantId: string; symbolId: string; vector: number[]; payload: SymbolVectorPayload }> = [];
        for (const { id: symbolId, vector } of results) {
            const sym = getSymbol(symbolId);
            if (!sym) continue;
            const payload: SymbolVectorPayload = {
                symbolId,
                name: sym.name,
                kind: sym.kind,
                filePath: sym.filePath,
                signature: sym.signature,
                docComment: sym.docComment,
                startLine: sym.startLine,
                endLine: sym.endLine,
            };
            points.push({
                qdrantId: symbolIdToUuid(symbolId),
                symbolId,
                vector,
                payload,
            });
        }

        if (!points.length) return 0;

        await this.client.upsert(this.collectionName, {
            points: points.map((p) => ({
                id: p.qdrantId,
                vector: p.vector,
                payload: { ...p.payload } as unknown as Record<string, unknown>,
            })),
        });

        this.logger.log(`Upserted ${points.length} vectors to Qdrant`);
        return points.length;
    }

    /** Delete points by symbol IDs (e.g. when a file is removed) */
    async deletePoints(symbolIds: string[]): Promise<void> {
        if (!this.client || !this.enabled || !symbolIds.length) return;

        const qdrantIds = symbolIds.map(symbolIdToUuid);
        await this.client.delete(this.collectionName, {
            points: qdrantIds,
        });
        this.logger.debug(`Deleted ${symbolIds.length} points from Qdrant`);
    }

    /** Vector search — returns symbol metadata with scores */
    async search(queryVector: number[], topK = 10): Promise<VectorSearchResult[]> {
        if (!this.client || !this.enabled) return [];

        const exists = await this.client.collectionExists(this.collectionName);
        if (!exists) return [];

        const results = await this.client.search(this.collectionName, {
            vector: queryVector,
            limit: topK,
            with_payload: true,
            with_vector: false,
            score_threshold: 0.3,
        });

        return results.map((r) => {
            const payload = (r.payload || {}) as unknown as SymbolVectorPayload;
            return {
                id: payload.symbolId ?? (r.id as string),
                score: r.score ?? 0,
                payload,
            };
        });
    }

    /** Recreate collection (e.g. for full re-index) */
    // async recreateCollection(): Promise<void> {
    //     if (!this.client) return;

    //     const exists = await this.client.collectionExists(this.collectionName);
    //     if (exists) {
    //         await this.client.deleteCollection(this.collectionName);
    //         this.logger.log(`Dropped collection ${this.collectionName}`);
    //         // Wait for delete to propagate (Qdrant Cloud eventual consistency)
    //         for (let i = 0; i < 15; i++) {
    //             const stillExists = await this.client.collectionExists(this.collectionName);
    //             if (!stillExists) break;
    //             await new Promise((r) => setTimeout(r, 500));
    //         }
    //     }

    //     await this.ensureCollection();
    // }
}
