import { Controller, Get, Param, Post } from '@nestjs/common';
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
}
