// src/ai/ai.module.ts
import {
  BadRequestException,
  Module,
  Controller,
  Post,
  Body,
  Res,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import { Document, Model, Schema, isValidObjectId } from 'mongoose';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { UserSchema } from './user.module';

// ===================== 类型 =====================
export type AiProviderType = 'gemini' | 'deepseek';
type AiStreamStatus = 'connecting' | 'pending' | 'streaming' | 'done' | 'error';
/** 连接失败（网络问题）还是上游 API 报错 */
export type AiErrorType = 'network' | 'api';
const AI_RECORD_MODEL_NAME = 'AiRecord';

/** 连接层错误特征：DNS/握手/超时/断开/流截断等 */
const NETWORK_ERROR_PATTERN =
  /(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ETIMEOUT|ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH|EPROTO|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|fetch failed|socket hang up|network error|Incomplete JSON segment at the end|premature close|terminated)/i;

const STREAM_TRUNCATED_PATTERN =
  /(Incomplete JSON segment at the end|premature close|terminated)/i;

export const classifyAiError = (err: any): AiErrorType => {
  const status = err?.status ?? err?.httpStatus;
  if (typeof status === 'number' && status >= 400 && status < 600) return 'api';
  const code = err?.code ?? err?.cause?.code;
  if (typeof code === 'number' && code >= 400 && code < 600) return 'api';
  if (typeof code === 'string' && /^[45]\d\d$/.test(code)) return 'api';
  if (typeof code === 'string' && NETWORK_ERROR_PATTERN.test(code)) return 'network';
  const message = `${err?.message || err || ''}`;
  if (NETWORK_ERROR_PATTERN.test(message)) return 'network';
  if (/\b(timeout|timed out)\b/i.test(message)) return 'network';
  return 'api';
};
const MODEL_IDS: Record<AiProviderType, string> = {
  gemini: 'gemini-2.5-flash',
  deepseek: 'deepseek-chat',
};

export interface LlmStreamChunk {
  text?: string;
  done?: boolean;
  error?: string;
  errorType?: AiErrorType;
}

export interface AiSseChunk {
  recordId?: string;
  sessionId?: string;
  modelId?: string;
  text?: string;
  content?: string;
  status?: AiStreamStatus;
  error?: string;
  errorType?: AiErrorType;
}

interface AiProviderOptions {
  model?: string;
  prompt: string;
  temperature?: number;
  schema?: object;
  systemInstruction?: string;
  userId?: string;
}

export interface AiRecordDocument extends Document {
  sessionId: string;
  userId?: string;

  // 业务
  bizId: string;

  // 模型
  provider?: AiProviderType;
  modelId: string;

  // 内容
  /** 最终给大模型的完整prompt，一定会有 */
  prompt: string;
  /** 用户输入的问题，不一定会有 */
  question?: string;
  content: string;

  // 状态
  status: AiStreamStatus;
  error: string | null;
  errorType?: AiErrorType;

  createdAt: Date;
  updatedAt: Date;
}
export type AiStreamModelParams = {
  temperature?: number;
  systemInstruction?: string;
  schema?: any;
};
export type AiStreamHooks = {
  onStart?: (recordId: string) => Promise<void> | void;
  /** 生成结束、写入记录之后、把 done 事件发给客户端之前 */
  onDone?: (recordId: string, content: string) => Promise<void> | void;
  /** 生成失败、写入 error 状态之后触发 */
  onError?: (recordId: string, error: string) => Promise<void> | void;
};
export type AiRequest = {
  recordId?: string;
  sessionId?: string;
  regenerate?: boolean;
  userId?: string;
  bizId?: string;
  modelId?: AiProviderType;
  question?: string;
  prompt?: string;
  res: Response;
} & AiStreamModelParams & AiStreamHooks;
const AiRecordSchema = new Schema<AiRecordDocument>(
  {
    sessionId: { type: String, required: true, index: true },
    userId: { type: String, required: false },

    bizId: { type: String, required: true },

    provider: { type: String, required: false },
    modelId: { type: String, required: true },

    prompt: { type: String, required: true },
    question: { type: String, required: false },
    content: { type: String, default: '' },

    status: {
      type: String,
      required: true,
      enum: ['connecting', 'pending', 'streaming', 'done', 'error'],
    },
    error: { type: String, required: false },
    errorType: {
      type: String,
      required: false,
      enum: ['network', 'api'],
    },
  },
  {
    collection: AI_RECORD_MODEL_NAME.toLowerCase(),
    timestamps: true,
  },
);

// ===================== Providers =====================
@Injectable()
class GeminiProvider {
  constructor(
    @InjectModel('User')
    private readonly userModel: Model<any>,
  ) {}

  private async resolveApiKey(userId?: string): Promise<string> {
    if (userId && isValidObjectId(userId)) {
      const user = await this.userModel
        .findById(userId)
        .select('settings.aiSetting.geminiKey')
        .lean();
      const key = `${(user as any)?.settings?.aiSetting?.geminiKey || ''}`.trim();
      if (key) return key;
    }
    const fallbackUser = await this.userModel
      .findOne({ 'settings.aiSetting.geminiKey': { $exists: true, $ne: '' } })
      .select('settings.aiSetting.geminiKey')
      .lean();
    return `${(fallbackUser as any)?.settings?.aiSetting?.geminiKey || ''}`.trim();
  }

  async *generateStream(
    options: AiProviderOptions,
  ): AsyncGenerator<LlmStreamChunk> {
    const apiKey = await this.resolveApiKey(options.userId);
    if (!apiKey) {
      yield { error: '请先在个人配置中设置 Gemini API Key', errorType: 'api' };
      return;
    }

    const ai = new GoogleGenAI({ apiKey });

    const stream = await ai.models.generateContentStream({
      model: options.model || MODEL_IDS.gemini,
      contents: options.prompt,
      config: {
        temperature: options.temperature ?? 0.2,
        responseMimeType: options.schema ? 'application/json' : undefined,
        responseSchema: options.schema,
        systemInstruction: options.systemInstruction,
      },
    });

    for await (const chunk of stream) {
      if (chunk.text) yield { text: chunk.text };
    }
    yield { done: true };
  }
}

@Injectable()
class DeepSeekProvider {
  async *generateStream(
    options: AiProviderOptions,
  ): AsyncGenerator<LlmStreamChunk> {
    const res = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model: options.model || MODEL_IDS.deepseek,
        messages: [
          ...(options.systemInstruction
            ? [{ role: 'system', content: options.systemInstruction }]
            : []),
          { role: 'user', content: options.prompt },
        ],
        temperature: options.temperature ?? 0.2,
        stream: true,
      }),
    });

    if (!res.ok || !res.body) {
      yield { error: `DeepSeek error ${res.status}: ${res.statusText}`, errorType: 'api' };
      return;
    }

    yield* this.readOpenAIStream(res.body);
  }

  private async *readOpenAIStream(
    body: ReadableStream,
  ): AsyncGenerator<LlmStreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') {
          yield { done: true };
          return;
        }
        try {
          const json = JSON.parse(data);
          const text = json.choices?.[0]?.delta?.content;
          if (text) yield { text };
        } catch {}
      }
    }
    yield { done: true };
  }
}

// ===================== Service =====================
@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private readonly emitters = new Map<string, EventEmitter>();

  constructor(
    @InjectModel(AI_RECORD_MODEL_NAME)
    private readonly aiRecordModel: Model<AiRecordDocument>,
    private readonly gemini: GeminiProvider,
    private readonly deepseek: DeepSeekProvider,
  ) {}

  private getEmitter(recordId: string): EventEmitter {
    let em = this.emitters.get(recordId);
    if (!em) {
      em = new EventEmitter();
      em.setMaxListeners(50);
      this.emitters.set(recordId, em);
    }
    return em;
  }

  private emit(recordId: string, modelId: string, chunk: AiSseChunk) {
    this.getEmitter(recordId).emit('chunk', { ...chunk, modelId });
  }

  private releaseEmitter(recordId: string) {
    const em = this.emitters.get(recordId);
    if (em) {
      em.removeAllListeners();
      this.emitters.delete(recordId);
    }
  }

  private getProvider(provider: AiProviderType) {
    if (provider === 'deepseek') return this.deepseek;
    return this.gemini;
  }

  async *streamGenerate({
    provider,
    modelId,
    prompt,
    temperature,
    schema,
  }: {
    provider: AiProviderType;
    modelId: AiRecordDocument['modelId'];
    prompt: string;
    temperature?: number;
    schema?: object;
  }): AsyncGenerator<LlmStreamChunk> {
    const impl = this.getProvider(provider);

    try {
      for await (const chunk of impl.generateStream({
        model: modelId,
        prompt,
        schema,
        temperature: temperature ?? 0.2,
      })) {
        yield chunk;
      }
    } catch (err: any) {
      this.logger.error(err);
      yield { error: err.message || 'AI failed', errorType: classifyAiError(err) };
    }
  }

  /**
   * 后台跑生成：与是否还有 HTTP 连接无关
   */
  private async runGeneration(params: {
    recordId: string;
    provider: AiProviderType;
    modelId: AiRecordDocument['modelId'];
    prompt: string;
    userId?: string;
    temperature?: number;
    schema?: object;
    onDone?: AiStreamHooks['onDone'];
    onError?: AiStreamHooks['onError'];
  } & AiStreamModelParams) {
    const { recordId } = params;
    const maxAttempts = 3;

    const finishSuccess = async (content: string) => {
      await this.aiRecordModel.updateOne(
        { _id: recordId },
        {
          $set: {
            status: 'done',
            content,
            updatedAt: new Date(),
          },
        },
      );
      await this.invokeOnDone(params.onDone, recordId, content);
      this.emit(recordId, params.modelId, { status: 'done', content });
      this.releaseEmitter(recordId);
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let fullText = '';
      let streamingStarted = false;

      try {
        // record 创建时即为 connecting；收到第一个 chunk 才代表连接已建立、开始生成
        for await (const chunk of this.streamGenerate(params)) {
          if (chunk.text) {
            const isFirstChunk = !streamingStarted;
            if (isFirstChunk) {
              streamingStarted = true;
              await this.aiRecordModel.updateOne(
                { _id: recordId },
                { $set: { status: 'streaming' } },
              );
            }
            fullText += chunk.text;
            await this.aiRecordModel.updateOne(
              { _id: recordId },
              { $set: { content: fullText, updatedAt: new Date() } },
            );
            this.emit(
              recordId,
              params.modelId,
              isFirstChunk ? { status: 'streaming', text: chunk.text } : { text: chunk.text },
            );
          }
          if (chunk.error) {
            await this.aiRecordModel.updateOne(
              { _id: recordId },
              {
                $set: {
                  status: 'error',
                  error: chunk.error,
                  errorType: chunk.errorType,
                  content: fullText,
                },
              },
            );
            this.emit(recordId, params.modelId, {
              error: chunk.error,
              errorType: chunk.errorType,
              status: 'error',
            });
            await this.invokeOnError(params.onError, recordId, chunk.error);
            this.releaseEmitter(recordId);
            return;
          }
          if (chunk.done) {
            const content = params.schema
              ? JSON.stringify(JSON.parse(fullText), null, 2)
              : fullText;
            await finishSuccess(content);
            return;
          }
        }

        // 模型没抛 done 时兜底
        const content = params.schema
          ? JSON.stringify(JSON.parse(fullText), null, 2)
          : fullText;
        await finishSuccess(content);
        return;
      } catch (err: any) {
        const message = `${err?.message || err || ''}`;
        if (STREAM_TRUNCATED_PATTERN.test(message)) {
          // 若主干 JSON 已经完整接收、仅末尾 SSE 元数据被截断，直接按成功落库
          if (params.schema && fullText.trim()) {
            try {
              const content = JSON.stringify(JSON.parse(fullText), null, 2);
              await finishSuccess(content);
              return;
            } catch {
              // JSON 确实未传完，走重试
            }
          }
          if (attempt < maxAttempts) {
            this.logger.warn(
              `Stream truncated on attempt ${attempt}/${maxAttempts} for ${recordId}: ${message}, retrying...`,
            );
            await this.aiRecordModel.updateOne(
              { _id: recordId },
              { $set: { content: '', updatedAt: new Date() } },
            );
            this.emit(recordId, params.modelId, { content: '' });
            continue;
          }
        }

        this.logger.error(err);
        const errorType = classifyAiError(err);
        await this.aiRecordModel.updateOne(
          { _id: recordId },
          {
            $set: {
              status: 'error',
              error: err.message || 'AI failed',
              errorType,
            },
          },
        );
        this.emit(recordId, params.modelId, {
          error: err.message || 'AI failed',
          errorType,
          status: 'error',
        });
        await this.invokeOnError(params.onError, recordId, err.message || 'AI failed');
        this.releaseEmitter(recordId);
        return;
      }
    }
  }

  private isEnd(record: AiRecordDocument | AiSseChunk) {
    return record.status ? ['done', 'error'].includes(record.status) : false;
  }

  /** 把某个 record 的 SSE 写到 res（历史 + 可选后续） */
  private async attachSse(
    res: Response,
    recordId: string,
    record: AiRecordDocument,
    recheck = false,
  ) {
    let closed = false;
    const write = (data: AiSseChunk) => {
      if (closed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };
    const end = () => {
      if (closed || res.writableEnded) return;
      closed = true;
      res.end();
    };

    // 根据当前状态先推一次，至少要给前端recordId
    write({
      recordId,
      sessionId: record.sessionId,
      modelId: MODEL_IDS[record.modelId as AiProviderType] || record.modelId,
      status: record.status,
      content: record.content || '',
      error: record.error || undefined,
      errorType: record.errorType || undefined,
    });

    // 已结束：直接把落库内容交给前端
    if (this.isEnd(record)) {
      end();
      return;
    }

    // 未结束：订阅后续。生成不依赖这条连接，断线后重连会再次走到这里。
    const em = this.getEmitter(recordId);
    const onChunk = (chunk: AiSseChunk) => {
      write({ ...chunk, recordId });
      if (this.isEnd(chunk)) {
        em.off('chunk', onChunk);
        end();
      }
    };
    em.on('chunk', onChunk);

    const cleanup = () => {
      em.off('chunk', onChunk);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);

    if (!recheck) return;
    // 订阅前记录可能已经结束，补一次库里的最终状态，避免重连挂住。
    const latest = await this.aiRecordModel.findById(recordId).lean();
    if (!latest || !this.isEnd(latest)) return;
    em.off('chunk', onChunk);
    write({
      recordId,
      status: latest.status,
      content: latest.content || '',
      error: latest.error || undefined,
      errorType: latest.errorType || undefined,
      modelId: MODEL_IDS[latest.modelId as AiProviderType] || latest.modelId,
    });
    end();
  }

  private setSseHeaders(res: Response) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
  }

  async stream(params: AiRequest): Promise<string> {
    let previous: AiRecordDocument | null = null;
    if (params.recordId) {
      previous = await this.aiRecordModel.findById(params.recordId).lean();
      if (!previous) throw new NotFoundException('AI record not found');
    }

    if (previous && params.bizId && previous.bizId !== params.bizId) {
      throw new BadRequestException('AI record belongs to another business');
    }

    if (previous && ['pending', 'connecting', 'streaming'].includes(previous.status)) {
      this.setSseHeaders(params.res);
      await this.attachSse(params.res, String(previous._id), previous, true);
      return String(previous._id);
    }
    if (previous && ['done', 'error'].includes(previous.status) && !params.regenerate) {
      this.setSseHeaders(params.res);
      await this.attachSse(params.res, String(previous._id), previous);
      return String(previous._id);
    }

    const prompt = params.prompt || previous?.prompt;
    const bizId = params.bizId || previous?.bizId;
    if (!prompt || !bizId) {
      throw new BadRequestException('bizId and prompt are required for a new request');
    }
    const provider = params.modelId || previous?.provider || previous?.modelId || 'gemini';
    if (provider !== 'gemini' && provider !== 'deepseek') {
      throw new BadRequestException('Unsupported AI provider');
    }
    const modelId = MODEL_IDS[provider];

    const record = await this.aiRecordModel.create({
      sessionId: previous?.sessionId || params.sessionId || randomUUID(),
      userId: params.userId || previous?.userId,
      bizId,
      provider,
      modelId,
      question: params.question || previous?.question,
      prompt,
      content: '',
      status: 'connecting',
    });
    const recordId = String(record._id);
    await params.onStart?.(recordId);
    this.setSseHeaders(params.res);
    await this.attachSse(params.res, recordId, record);
    void this.runGeneration({
      recordId,
      provider,
      modelId: record.modelId,
      prompt,
      userId: record.userId,
      temperature: params.temperature,
      schema: params.schema,
      onDone: params.onDone,
      onError: params.onError,
    });
    return recordId;
  }

  /** 后台无头执行一次 AI 生成（不依赖 HTTP Response），用于定时重试等后台任务 */
  async runHeadless(
    params: Omit<AiRequest, 'res' | 'recordId' | 'regenerate'>,
  ): Promise<string> {
    if (!params.prompt || !params.bizId) {
      throw new BadRequestException('bizId and prompt are required');
    }
    const provider = params.modelId || 'gemini';
    if (provider !== 'gemini' && provider !== 'deepseek') {
      throw new BadRequestException('Unsupported AI provider');
    }
    const modelId = MODEL_IDS[provider];
    const record = await this.aiRecordModel.create({
      sessionId: params.sessionId || randomUUID(),
      userId: params.userId,
      bizId: params.bizId,
      provider,
      modelId,
      question: params.question,
      prompt: params.prompt,
      content: '',
      status: 'connecting',
    });
    const recordId = String(record._id);
    await params.onStart?.(recordId);
    await this.runGeneration({
      recordId,
      provider,
      modelId: record.modelId,
      prompt: params.prompt,
      userId: record.userId,
      temperature: params.temperature,
      schema: params.schema,
      onDone: params.onDone,
      onError: params.onError,
    });
    return recordId;
  }

  private async invokeOnDone(
    onDone: AiStreamHooks['onDone'],
    recordId: string,
    content: string,
  ) {
    if (!onDone) return;
    try {
      await onDone(recordId, content);
    } catch (error) {
      this.logger.error(error);
    }
  }

  private async invokeOnError(
    onError: AiStreamHooks['onError'],
    recordId: string,
    errorMsg: string,
  ) {
    if (!onError) return;
    try {
      await onError(recordId, errorMsg);
    } catch (error) {
      this.logger.error(error);
    }
  }

  async getRecord(_id: string) {
    if (!isValidObjectId(_id)) return null;
    return this.aiRecordModel.findById(_id).lean();
  }

  async getRecords(recordIds: string[]) {
    return this.aiRecordModel
      .find({ _id: { $in: recordIds.filter(isValidObjectId) } })
      .lean();
  }

  async getRecordStatuses(recordIds: string[]) {
    return this.aiRecordModel
      .find(
        { _id: { $in: recordIds.filter(isValidObjectId) } },
        { _id: 1, status: 1 },
      )
      .lean();
  }
}

@Controller('api/ai')
export class AiController {
  constructor(private readonly aiService: AiService) {}

  @Post('stream')
  async stream(
    @Body() body: Omit<AiRequest, 'res' | 'onStart'>,
    @Res() res: Response,
  ) {
    await this.aiService.stream({
      ...body,
      res,
    });
  }
}

// ===================== Module =====================
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: AI_RECORD_MODEL_NAME, schema: AiRecordSchema },
      { name: 'User', schema: UserSchema },
    ]),
  ],
  controllers: [AiController],
  providers: [AiService, GeminiProvider, DeepSeekProvider],
  exports: [AiService],
})
export class AiModule {}
