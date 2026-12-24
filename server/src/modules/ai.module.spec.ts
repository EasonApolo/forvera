import { EventEmitter } from 'events';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { MongooseModule } from '@nestjs/mongoose';
import { model, Schema } from 'mongoose';
import {
  AiModule,
  AiService,
  AgyProvider,
  classifyAiError,
  extractAgyOutput,
  toStandardJsonSchema,
} from './ai.module';

describe('classifyAiError', () => {
  it('treats upstream HTTP statuses as api errors', () => {
    expect(classifyAiError(Object.assign(new Error('Too Many Requests'), { status: 429 }))).toBe('api');
    expect(classifyAiError(Object.assign(new Error('bad request'), { code: 400 }))).toBe('api');
    expect(classifyAiError(Object.assign(new Error('unauthorized'), { code: '401' }))).toBe('api');
  });

  it('treats socket-level failures as network errors', () => {
    expect(classifyAiError(Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }))).toBe('network');
    expect(classifyAiError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toBe('network');
    expect(classifyAiError(new Error('fetch failed'))).toBe('network');
    expect(classifyAiError(new Error('Socket connection timed out'))).toBe('network');
  });
});

describe('AiRecord schema', () => {
  it('accepts empty content while a new record is pending', () => {
    const feature = Reflect.getMetadata(MODULE_METADATA.IMPORTS, AiModule)
      .find((entry: { module: unknown }) => entry.module === MongooseModule);
    const provider = feature.providers.find((entry: { provide: string }) => entry.provide === 'AiRecordModel');
    let recordSchema: Schema;
    provider.useFactory({ models: {}, model: (_name: string, schema: Schema) => {
      recordSchema = schema;
      return {};
    } });
    const Record = model('AiRecordValidationTest', recordSchema!);

    expect(new Record({
      sessionId: 'session', bizId: 'dictionary', modelId: 'gemini',
      prompt: 'word', content: '', status: 'pending',
    }).validateSync()).toBeUndefined();
  });
});

describe('DeepSeekProvider', () => {
  it('parses streamed text without Grok', async () => {
    const Provider = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AiModule)
      .find((entry: { name: string }) => entry.name === 'DeepSeekProvider');
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n',
          ));
          controller.close();
        },
      }),
    } as Response);

    try {
      const chunks = [];
      for await (const chunk of new Provider().generateStream({ prompt: 'test' })) {
        chunks.push(chunk);
      }
      expect(chunks).toEqual([{ text: 'hello' }, { done: true }]);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('labels upstream HTTP failures as api errors', async () => {
    const Provider = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AiModule)
      .find((entry: { name: string }) => entry.name === 'DeepSeekProvider');
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
    } as Response);

    try {
      const chunks = [];
      for await (const chunk of new Provider().generateStream({ prompt: 'test' })) {
        chunks.push(chunk);
      }
      expect(chunks).toEqual([{ error: 'DeepSeek error 429: Too Many Requests', errorType: 'api' }]);
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe('AiService.stream', () => {
  const makeResponse = () => {
    const res = new EventEmitter() as EventEmitter & {
      writableEnded: boolean;
      write: jest.Mock;
      end: jest.Mock;
      setHeader: jest.Mock;
      flushHeaders: jest.Mock;
    };
    res.writableEnded = false;
    res.write = jest.fn();
    res.end = jest.fn(() => { res.writableEnded = true; });
    res.setHeader = jest.fn();
    res.flushHeaders = jest.fn();
    return res;
  };

  const makeService = (previous: any = null, reply: string | Error = '{"value":1}') => {
    const model = {
      findById: jest.fn(() => ({ lean: async () => previous })),
      findOne: jest.fn(() => ({ sort: () => ({ lean: async () => previous }) })),
      create: jest.fn(async (data) => ({ ...data, _id: 'new-record' })),
      updateOne: jest.fn(async () => ({})),
    };
    const provider = {
      generateStream: jest.fn(async function* () {
        if (reply instanceof Error) throw reply;
        yield { text: reply };
        yield { done: true };
      }),
    };
    return { service: new AiService(model as any, provider as any, provider as any), model, provider };
  };

  const existing = {
    _id: 'existing-record',
    sessionId: 'existing-session',
    bizId: 'dictionary',
    modelId: 'gemini',
    prompt: 'old prompt',
    content: '{"value":1}',
    status: 'done',
  };

  it('creates a new session when no record or session is supplied and formats JSON once', async () => {
    const { service, model, provider } = makeService();
    const res = makeResponse();
    const onStart = jest.fn();
    await service.stream({ bizId: 'dictionary', prompt: 'new prompt', schema: {}, res: res as any, onStart });
    await new Promise(setImmediate);

    expect(model.create).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: expect.any(String), provider: 'gemini', modelId: 'gemini-2.5-flash', status: 'connecting',
    }));
    expect(onStart).toHaveBeenCalledWith('new-record');
    expect(provider.generateStream).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-2.5-flash' }));
    const events = res.write.mock.calls.map(([data]) => JSON.parse(data.slice(6)));
    expect(events.map(event => event.modelId)).toEqual(['gemini-2.5-flash', 'gemini-2.5-flash', 'gemini-2.5-flash']);
    // 连接中 → 第一个 chunk 到达后转 streaming（随文本一起下发）
    expect(events.map(event => event.status)).toEqual(['connecting', 'streaming', 'done']);
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'new-record' },
      { $set: expect.objectContaining({ status: 'done', content: '{\n  "value": 1\n}' }) },
    );
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('"content":"{\\n  \\"value\\": 1\\n}"'));
  });

  it('reconnects an in-progress record even when regeneration is requested', async () => {
    const { service, model } = makeService({ ...existing, status: 'streaming' });
    const res = makeResponse();
    await service.stream({ recordId: existing._id, regenerate: true, res: res as any });
    expect(model.create).not.toHaveBeenCalled();
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('"status":"streaming"'));
  });

  it('sends the stored result when a record finishes before reconnect subscribes', async () => {
    const streaming = { ...existing, status: 'streaming', content: '{"partial":true}' };
    const done = { ...existing, status: 'done', content: '{\n  "value": 1\n}' };
    let reads = 0;
    const model = {
      findById: jest.fn(() => ({
        lean: async () => (reads++ === 0 ? streaming : done),
      })),
      findOne: jest.fn(() => ({ sort: () => ({ lean: async () => null }) })),
      create: jest.fn(async (data) => ({ ...data, _id: 'new-record' })),
      updateOne: jest.fn(async () => ({})),
    };
    const provider = { generateStream: jest.fn() };
    const service = new AiService(model as any, provider as any, provider as any);
    const res = makeResponse();

    await service.stream({ recordId: existing._id, res: res as any });

    const events = res.write.mock.calls.map(([data]) => JSON.parse(data.slice(6)));
    expect(events.map((event) => event.status)).toEqual(['streaming', 'done']);
    expect(events[1].content).toBe(done.content);
    expect(res.end).toHaveBeenCalled();
    expect(model.create).not.toHaveBeenCalled();
    expect(provider.generateStream).not.toHaveBeenCalled();
  });

  it('returns completed records when given a record id', async () => {
    const { service, model } = makeService(existing);
    const res = makeResponse();
    await service.stream({ recordId: existing._id, res: res as any });
    expect(model.create).not.toHaveBeenCalled();
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('"modelId":"gemini-2.5-flash"'));
    expect(res.end).toHaveBeenCalled();
  });

  it('stores and streams DeepSeek model ID separately from its provider', async () => {
    const { service, model, provider } = makeService();
    const res = makeResponse();
    await service.stream({ bizId: 'dictionary', prompt: 'word', modelId: 'deepseek', res: res as any });
    await new Promise(setImmediate);
    expect(model.create).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'deepseek', modelId: 'deepseek-chat',
    }));
    expect(provider.generateStream).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-chat' }));
    expect(res.write.mock.calls.map(([data]) => JSON.parse(data.slice(6)).modelId)).toEqual([
      'deepseek-chat', 'deepseek-chat', 'deepseek-chat',
    ]);
  });

  it('returns failed records without regenerating until explicitly requested', async () => {
    const { service, model } = makeService({ ...existing, status: 'error', error: 'models/gemini is not found' });
    const res = makeResponse();
    const onStart = jest.fn();
    await service.stream({ recordId: existing._id, res: res as any, onStart });
    expect(model.create).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('models/gemini is not found'));
    expect(res.end).toHaveBeenCalled();

    await service.stream({ recordId: existing._id, regenerate: true, res: makeResponse() as any, onStart });
    expect(model.create).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: existing.sessionId, status: 'connecting', provider: 'gemini', modelId: 'gemini-2.5-flash',
    }));
    expect(onStart).toHaveBeenCalledWith('new-record');
  });

  it('marks a connection-phase failure as a network error', async () => {
    const { service, model } = makeService(
      null,
      Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }),
    );
    const res = makeResponse();
    await service.stream({ bizId: 'dictionary', prompt: 'test', res: res as any });
    await new Promise(setImmediate);

    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'new-record' },
      { $set: expect.objectContaining({ status: 'error', errorType: 'network' }) },
    );
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('"errorType":"network"'));
  });

  it('rejects a removed provider instead of routing it to Gemini', async () => {
    const { service, model } = makeService();
    await expect(service.stream({
      bizId: 'dictionary', prompt: 'test', modelId: 'grok' as any, res: makeResponse() as any,
    })).rejects.toThrow('Unsupported AI provider');
    expect(model.create).not.toHaveBeenCalled();
  });

  it('creates a new question in an existing session without replaying its prior record', async () => {
    const { service, model } = makeService(existing);
    const res = makeResponse();
    await service.stream({ sessionId: existing.sessionId, bizId: existing.bizId, prompt: 'next question', res: res as any });
    expect(model.findById).not.toHaveBeenCalled();
    expect(model.create).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: existing.sessionId, prompt: 'next question',
    }));
  });

  it('regenerates completed records in the same session with a new record id', async () => {
    const { service, model } = makeService(existing);
    const res = makeResponse();
    const onStart = jest.fn();
    await service.stream({ recordId: existing._id, regenerate: true, prompt: 'new prompt', res: res as any, onStart });
    expect(model.create).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: existing.sessionId, prompt: 'new prompt', bizId: existing.bizId,
    }));
    expect(onStart).toHaveBeenCalledWith('new-record');
  });

  it('marks an invalid schema reply as an error instead of done', async () => {
    const { service, model } = makeService(null, 'not json');
    const res = makeResponse();
    await service.stream({ bizId: 'dictionary', prompt: 'test', schema: {}, res: res as any });
    await new Promise(setImmediate);
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'new-record' },
      { $set: expect.objectContaining({ status: 'error' }) },
    );
    expect(res.write).toHaveBeenCalledWith(expect.stringContaining('"status":"error"'));
  });

  it('routes agy provider requests to AgyProvider', async () => {
    const callOrder: string[] = [];
    const model = {
      findById: jest.fn(() => ({ lean: async () => null })),
      findOne: jest.fn(() => ({ sort: () => ({ lean: async () => null }) })),
      create: jest.fn(async (data) => ({ ...data, _id: 'agy-record' })),
      updateOne: jest.fn(async (_filter, update) => {
        if (update?.$set?.status === 'done') callOrder.push('db-saved');
        return {};
      }),
    };
    const apiProvider = { generateStream: jest.fn() };
    const agyProvider = {
      generateStream: jest.fn(async function* (opts: any) {
        opts.onConversationId?.('agy-conv-1');
        yield { text: '{"value":42}' };
        yield { done: true };
      }),
      deleteConversation: jest.fn(async (id: string) => {
        callOrder.push(`delete:${id}`);
      }),
    };
    const service = new AiService(
      model as any,
      apiProvider as any,
      apiProvider as any,
      agyProvider as any,
    );
    const res = makeResponse();
    await service.stream({
      bizId: 'dictionary_look_up_word',
      modelId: 'agy',
      prompt: 'test',
      schema: {},
      res: res as any,
      onDone: async () => {
        callOrder.push('onDone');
      },
    });
    await new Promise(setImmediate);

    expect(model.create).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'agy', modelId: 'agy-cli' }),
    );
    expect(apiProvider.generateStream).not.toHaveBeenCalled();
    expect(agyProvider.generateStream).toHaveBeenCalledTimes(1);
    expect(model.updateOne).toHaveBeenCalledWith(
      { _id: 'agy-record' },
      { $set: expect.objectContaining({ status: 'done', content: '{\n  "value": 42\n}' }) },
    );
    expect(callOrder).toEqual(['db-saved', 'onDone', 'delete:agy-conv-1']);
  });

  it('selects provider from user settings.aiSetting.provider when modelId is omitted', async () => {
    const model = {
      findById: jest.fn(() => ({ lean: async () => null })),
      findOne: jest.fn(() => ({ sort: () => ({ lean: async () => null }) })),
      create: jest.fn(async (data) => ({ ...data, _id: 'user-pref-record' })),
      updateOne: jest.fn(async () => ({})),
    };
    const userModel = {
      findById: jest.fn(() => ({ select: () => ({ lean: async () => ({ settings: { aiSetting: { provider: 'agy' } } }) }) })),
      findOne: jest.fn(() => ({ select: () => ({ lean: async () => ({ settings: { aiSetting: { provider: 'agy' } } }) }) })),
    };
    const apiProvider = { generateStream: jest.fn() };
    const agyProvider = {
      generateStream: jest.fn(async function* () {
        yield { text: '{"ok":true}' };
        yield { done: true };
      }),
    };
    const service = new AiService(
      model as any,
      apiProvider as any,
      apiProvider as any,
      agyProvider as any,
      userModel as any,
    );
    const res = makeResponse();
    await service.stream({
      bizId: 'dictionary_look_up_word',
      prompt: 'test',
      schema: {},
      res: res as any,
    });
    await new Promise(setImmediate);

    expect(model.create).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'agy', modelId: 'agy-cli' }),
    );
    expect(apiProvider.generateStream).not.toHaveBeenCalled();
    expect(agyProvider.generateStream).toHaveBeenCalledTimes(1);
  });
});

describe('AgyProvider helpers', () => {
  it('converts @google/genai schema types and nullable fields to standard JSON Schema', () => {
    expect(
      toStandardJsonSchema({
        type: 'OBJECT',
        properties: {
          word: { type: 'STRING' },
          note: { type: 'STRING', nullable: true },
          items: { type: 'ARRAY', items: { type: 'NUMBER' } },
        },
        required: ['word'],
      }),
    ).toEqual({
      type: 'object',
      properties: {
        word: { type: 'string' },
        note: { type: ['string', 'null'] },
        items: { type: 'array', items: { type: 'number' } },
      },
      required: ['word'],
    });
  });

  it('extracts structured_output, fenced result text, and auth errors from agy output', () => {
    expect(
      extractAgyOutput(JSON.stringify({ structured_output: { word: 'cat' } }), true),
    ).toEqual({ text: '{"word":"cat"}' });

    expect(
      extractAgyOutput(
        JSON.stringify({ result: '```json\n{"word":"dog"}\n```' }),
        true,
      ),
    ).toEqual({ text: '{"word":"dog"}' });

    expect(
      extractAgyOutput('Authentication required. Please visit the URL to log in:', true),
    ).toEqual({
      error: 'agy 未登录或登录态不可用，请先在终端完成 agy 登录',
      errorType: 'api',
    });

    expect(
      extractAgyOutput(JSON.stringify({ is_error: true, error: 'ETIMEDOUT' }), true),
    ).toEqual({ error: 'ETIMEDOUT', errorType: 'network' });
  });

  it('streams text_delta from stream-json and passes 7890 proxy env vars', async () => {
    const childProcess = require('child_process');
    const mockStdout = new EventEmitter();
    const mockStderr = new EventEmitter();
    const mockChild = Object.assign(new EventEmitter(), {
      stdout: mockStdout,
      stderr: mockStderr,
      kill: jest.fn(),
    });
    const spawnSpy = jest.spyOn(childProcess, 'spawn').mockImplementation(() => {
      setImmediate(() => {
        mockStdout.emit(
          'data',
          Buffer.from(
            [
              JSON.stringify({ event: 'init', conversation_id: 'c1' }),
              JSON.stringify({
                event: 'step_update',
                step_update: { step_type: 'agent_response', text_delta: '{"ok":' },
              }),
              JSON.stringify({
                event: 'step_update',
                step_update: { step_type: 'agent_response', text_delta: 'true}' },
              }),
              JSON.stringify({
                event: 'result',
                result: { status: 'SUCCESS', structured_output: { ok: true } },
              }),
            ].join('\n') + '\n',
          ),
        );
        mockChild.emit('close', 0);
      });
      return mockChild;
    });

    try {
      const provider = new AgyProvider();
      const onConversationId = jest.fn();
      const chunks = [];
      for await (const chunk of provider.generateStream({
        prompt: 'hello',
        schema: { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } },
        onConversationId,
      })) {
        chunks.push(chunk);
      }
      expect(chunks).toEqual([{ text: '{"ok":' }, { text: 'true}' }, { done: true }]);
      expect(onConversationId).toHaveBeenCalledWith('c1');
      const [, args, spawnOpts] = spawnSpy.mock.calls[0] as [
        string,
        string[],
        { env: NodeJS.ProcessEnv },
      ];
      expect(args).toEqual(
        expect.arrayContaining(['-p', '--output-format', 'stream-json', '--model', 'gemini-4-hydrogen-low', '--json-schema']),
      );
      expect(spawnOpts.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
      expect(spawnOpts.env.HTTP_PROXY).toBe('http://127.0.0.1:7890');
    } finally {
      spawnSpy.mockRestore();
    }
  });
});