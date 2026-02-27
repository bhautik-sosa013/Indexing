import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { IndexingModule } from './indexing/indexing.module';
import { AstParserService } from './indexing/ast_parser.service';
import { ConfigModule } from '@nestjs/config';
import { IndexingController } from './indexing/indexing.controller';
import { IndexingService } from './indexing/indexing.service';
import { EmbeddingsService } from './indexing/embeddings.service';
import { JsonStoreService } from './indexing/json.store';
import { QdrantService } from './indexing/qdrant.service';
// import { Neo4jService } from './indexing/neo4j.service';

@Module({
  imports: [ConfigModule.forRoot(), IndexingModule],
  controllers: [AppController, IndexingController],
  providers: [AppService, AstParserService, IndexingService, EmbeddingsService, JsonStoreService, QdrantService],
})
export class AppModule { }
