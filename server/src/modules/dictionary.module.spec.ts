import { MODULE_METADATA } from '@nestjs/common/constants';
import { AiService } from './ai.module';
import { DictionaryModule } from './dictionary.module';

describe('DictionaryController.analyze', () => {
  const Controller = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, DictionaryModule)[0];

  const makeController = (recordId?: string, record?: object) => {
    const dictionaryModel = {
      findOne: jest.fn(async () => recordId ? { aiRecordId: recordId } : null),
      findOneAndUpdate: jest.fn(async () => ({})),
      find: jest.fn(() => ({ sort: () => ({ lean: async () => [] }) })),
    };
    const aiService = {
      getRecord: jest.fn(async () => record || null),
      getRecords: jest.fn(async () => record ? [record as any] : []),
      stream: jest.fn(async (params) => {
        if (!params.recordId || params.regenerate) {
          await params.onStart('new-record');
        }
      }),
    };
    const learningModel = {
      bulkWrite: jest.fn(async () => ({ upsertedCount: 0 })),
      countDocuments: jest.fn(async () => 0),
      aggregate: jest.fn(async () => []),
      deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
    };
    const Service = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, DictionaryModule)
      .find((provider: any) => provider !== AiService);
    const dictionaryService = new Service(dictionaryModel, learningModel, aiService);
    const controller = new Controller(dictionaryService, aiService);
    return { controller, dictionaryModel, aiService };
  };

  it('starts a new session and stores only the AI record link for a new word', async () => {
    const { controller, dictionaryModel, aiService } = makeController();
    await controller.analyze({ word: ' CAT ' }, {});
    expect(aiService.stream).toHaveBeenCalledWith(expect.objectContaining({
      recordId: undefined, regenerate: false, bizId: 'dictionary_look_up_word',
      question: 'cat',
    }));
    expect(aiService.stream.mock.calls[0][0]).not.toHaveProperty('sessionId');
    expect(dictionaryModel.findOneAndUpdate).toHaveBeenCalledWith(
      { word: 'cat' },
      { $set: { aiRecordId: 'new-record' }, $unset: { analysis: '', root: '', classificationPaths: '' } },
      { upsert: true, new: true },
    );
  });

  it('uses the same record for an existing word', async () => {
    const { controller, aiService, dictionaryModel } = makeController('old-record', { status: 'done' });
    await controller.analyze({ word: 'cat' }, {});
    expect(aiService.stream).toHaveBeenCalledWith(expect.objectContaining({
      recordId: 'old-record', regenerate: false,
    }));
    expect(dictionaryModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('requests regeneration and updates the word link to the new record', async () => {
    const { controller, aiService, dictionaryModel } = makeController('old-record', { status: 'done' });
    await controller.analyze({ word: 'cat', isRegenerate: true }, {});
    expect(aiService.stream).toHaveBeenCalledWith(expect.objectContaining({
      recordId: 'old-record', regenerate: true,
    }));
    expect(dictionaryModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('DictionaryService learning words', () => {
  const Service = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, DictionaryModule)
    .find((provider: any) => provider !== AiService);

  it('extracts english words from mixed-punctuation text, filtering short fragments', () => {
    const service = new Service({} as any, {} as any, {} as any);
    expect(service.extractWords("Hello, world! 你好；this is a test. don't stop——okay?"))
      .toEqual(['don', 'hello', 'okay', 'stop', 'test', 'this', 'world']);
    expect(service.extractWords('')).toEqual([]);
  });

  it('adds learning words while skipping already queried ones', async () => {
    const bulkWrite = jest.fn(async (_ops: any[]) => ({ upsertedCount: 2 }));
    const countDocuments = jest.fn(async () => 5);
    const dictionaryModel = {
      find: jest.fn(() => ({ lean: async () => [{ word: 'chop' }] })),
    };
    const learningModel = { bulkWrite, countDocuments };
    const service = new Service(dictionaryModel as any, learningModel as any, {} as any);

    const result = await service.addLearningWords('Chop, hello world!');

    expect(result).toEqual({ success: true, addedCount: 2, skippedQueried: 1, total: 5 });
    expect(bulkWrite.mock.calls[0][0].map((op: any) => op.updateOne.filter.word))
      .toEqual(['hello', 'world']);
  });
});

describe('DictionaryService adoptAnalysis', () => {
  const Service = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, DictionaryModule)
    .find((provider: any) => provider !== AiService);

  const analysis = (fields: Record<string, unknown>) => JSON.stringify(fields);

  it('moves a misspelled lookup onto the corrected word from the same result', async () => {
    const findOne = jest.fn(async () => null);
    const findOneAndUpdate = jest.fn(async () => ({}));
    const deleteMany = jest.fn(async () => ({ deletedCount: 1 }));
    const learningDelete = jest.fn(async () => ({ deletedCount: 1 }));
    const service = new Service(
      { findOne, findOneAndUpdate, deleteMany },
      { deleteMany: learningDelete, countDocuments: jest.fn(async () => 0) },
      {} as any,
    );

    const result = await service.adoptAnalysis('gretest', analysis({
      isWordValid: false,
      searchedWord: 'gretest',
      correctedWord: 'greatest',
      canonicalWord: 'greatest',
      word: 'greatest',
    }), 'record-1');

    expect(result).toMatchObject({ relinked: true, target: 'greatest' });
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { word: 'greatest' },
      { $set: { aiRecordId: 'record-1', classificationPaths: [] }, $unset: { analysis: '', root: '' } },
      { upsert: true, new: true },
    );
    expect(deleteMany).toHaveBeenCalledWith({ word: 'gretest' });
    expect(learningDelete).toHaveBeenCalledWith({ word: 'greatest' });
  });

  it('points an existing target word at the same running ai record', async () => {
    const findOneAndUpdate = jest.fn(async () => ({}));
    const deleteMany = jest.fn(async () => ({ deletedCount: 1 }));
    const service = new Service(
      { findOneAndUpdate, deleteMany },
      { deleteMany: jest.fn(async () => ({ deletedCount: 0 })), countDocuments: jest.fn(async () => 0) },
      {} as any,
    );

    const result = await service.adoptAnalysis('added', analysis({
      isWordValid: true,
      searchedWord: 'added',
      canonicalWord: 'add',
      word: 'add',
    }), 'record-new');

    expect(result).toMatchObject({ relinked: true, target: 'add' });
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { word: 'add' },
      { $set: { aiRecordId: 'record-new', classificationPaths: [] }, $unset: { analysis: '', root: '' } },
      { upsert: true, new: true },
    );
    expect(deleteMany).toHaveBeenCalledWith({ word: 'added' });
  });
});

describe('DictionaryService categories', () => {
  const Service = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, DictionaryModule)
    .find((provider: any) => provider !== AiService);

  const contentWith = (classifications: string[][]) => JSON.stringify({
    meanings: [{
      partOfSpeech: 'noun',
      definitions: classifications.map((classification) => ({ meaning: 'x', classification })),
    }],
  });

  it('builds a nested category tree with subtree counts and an unclassified bucket', async () => {
    const rows = [
      { word: 'chop', aiRecordId: 'r1', updatedAt: new Date('2026-01-02T00:00:00.000Z') },
      { word: 'chopper', aiRecordId: 'r2', createdAt: new Date('2026-01-01T00:00:00.000Z') },
      { word: 'legacy', aiRecordId: 'r3' },
    ];
    const dictionaryModel = {
      find: jest.fn(() => ({ sort: () => ({ lean: async () => rows }) })),
    };
    const aiService = {
      getRecords: jest.fn(async () => [
        { _id: 'r1', content: contentWith([['自然', '生物', '动物'], ['人类生活', '饮食', '烹饪']]) },
        { _id: 'r2', content: contentWith([['人类生活', '饮食', '烹饪']]) },
        { _id: 'r3', content: contentWith([]) },
      ]),
    };
    const learningModel = {
      bulkWrite: jest.fn(async () => ({ upsertedCount: 0 })),
      countDocuments: jest.fn(async () => 0),
      aggregate: jest.fn(async () => []),
      deleteMany: jest.fn(async () => ({ deletedCount: 0 })),
    };
    const service = new Service(dictionaryModel, learningModel, aiService);

    expect(service.buildPrompt({ word: 'chopper' })).toContain('Historical Thesaurus of English');
    expect(service.buildPrompt({ word: 'chopper', knownCategoryPaths: ['自然/生物'] }))
      .toContain('- 自然/生物');

    const { items, wordCount } = await service.getCategoryGroups();
    expect(wordCount).toBe(3);
    // 子树词数降序，未分类垫底
    expect(items.map((item: any) => item.label)).toEqual(['人类生活', '自然', '未分类']);
    expect(items[0]).toMatchObject({ count: 2 });
    expect(items[0].children[0]).toMatchObject({ label: '饮食', count: 2 });
    expect(items[0].children[0].children[0].words.map((w: any) => w.word).sort())
      .toEqual(['chop', 'chopper']);
    expect(items[0].children[0].children[0].words).toEqual(expect.arrayContaining([
      expect.objectContaining({ word: 'chop', updatedAt: '2026-01-02T00:00:00.000Z' }),
      expect.objectContaining({ word: 'chopper', updatedAt: '2026-01-01T00:00:00.000Z' }),
    ]));
    expect(items[2]).toMatchObject({
      label: '未分类', count: 1,
      words: [expect.objectContaining({ word: 'legacy' })],
    });
  });
});

describe('DictionaryService error retry scheduler', () => {
  const Service = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, DictionaryModule)
    .find((provider: any) => provider !== AiService);

  afterEach(() => {
    jest.useRealTimers();
  });

  it('picks the earliest error word, retries one, and cancels when none remain', async () => {
    jest.useFakeTimers();
    let records = [
      { _id: 'rec-done', status: 'done' },
      { _id: 'rec-err-1', status: 'error' },
      { _id: 'rec-err-2', status: 'error' },
    ];
    const rows = [
      { word: 'okword', aiRecordId: 'rec-done', createdAt: new Date('2026-01-01T00:00:00Z') },
      { word: 'firsterr', aiRecordId: 'rec-err-1', createdAt: new Date('2026-01-02T00:00:00Z') },
      { word: 'seconderr', aiRecordId: 'rec-err-2', createdAt: new Date('2026-01-03T00:00:00Z') },
    ];
    const dictionaryModel = {
      find: jest.fn(() => ({ sort: () => ({ lean: async () => rows }) })),
      findOneAndUpdate: jest.fn(async () => ({})),
      updateOne: jest.fn(async () => ({})),
    };
    const aiService = {
      getRecordStatuses: jest.fn(async () => records),
      getRecords: jest.fn(async () => []),
      runHeadless: jest.fn(async () => {
        // 模拟 firsterr 和 seconderr 均已修复，之后无 error 词
        records = [
          { _id: 'rec-done', status: 'done' },
          { _id: 'rec-err-1', status: 'done' },
          { _id: 'rec-err-2', status: 'done' },
        ];
        return 'new-rec';
      }),
    };
    const service = new Service(dictionaryModel, {} as any, aiService);

    expect(await service.findEarliestErrorWord()).toBe('firsterr');

    service.scheduleErrorRetryTimer(false);
    expect(service.hasErrorRetryTimer()).toBe(true);

    // 手动查词触发重设：59 分钟时不应执行，推迟到重设后的 1 小时
    jest.advanceTimersByTime(59 * 60 * 1000);
    service.resetErrorRetryTimerIfActive();
    jest.advanceTimersByTime(2 * 60 * 1000);
    expect(aiService.runHeadless).not.toHaveBeenCalled();

    jest.advanceTimersByTime(58 * 60 * 1000);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }

    expect(aiService.runHeadless).toHaveBeenCalledTimes(1);
    expect(aiService.runHeadless).toHaveBeenCalledWith(expect.objectContaining({
      question: 'firsterr',
    }));
    expect(service.hasErrorRetryTimer()).toBe(false);
  });
});