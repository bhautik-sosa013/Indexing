import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { IndexingService } from './indexing.service';

@Controller('indexing')
export class IndexingController {
    constructor(private readonly indexingService: IndexingService) { }

    @Post('index-workplace')
    async index() {
        return this.indexingService.indexWorkspace();
    }

    @Post('index-file/:filePath')
    async getIndex(@Param('filePath') filePath: string) {
        return this.indexingService.indexFile(filePath);
    }

    @Post('semantic-search')
    async semanticSearch(@Body('input') query: string, @Body('topK') topK = 7) {
        return this.indexingService.semanticSearch(query, topK);
    }

    @Post('semantic-search/traverse')
    async traverseSearchResults(
        @Body('input') query: string,
        @Body('topK') topK = 7,
        @Body('depth') depth?: number,
    ) {
        return this.indexingService.traverseSearchResults(query, topK, { depth });
    }
};
