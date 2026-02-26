import { Module } from '@nestjs/common';
import { IndexingService } from './indexing.service';
import { AstParserService } from './ast_parser.service';
import { IndexingController } from './indexing.controller';
import { ConfigService } from '@nestjs/config';
import { EmbeddingsService } from './embeddings.service';
import { JsonStoreService } from './json.store';

@Module({
  providers: [IndexingService, AstParserService, ConfigService, EmbeddingsService, JsonStoreService],
  controllers: [IndexingController]
})
export class IndexingModule { }
