import { Test, TestingModule } from '@nestjs/testing';
import { IndexingController } from './indexing.controller';

describe('IndexingController', () => {
  let controller: IndexingController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [IndexingController],
    }).compile();

    controller = module.get<IndexingController>(IndexingController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });
});
