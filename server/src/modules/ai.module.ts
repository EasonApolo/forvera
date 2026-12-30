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
import { spawn } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { UserSchema } from './user.module';

// ===================== 类型 =====================
export type AiProviderType = 'gemini' | 'deepseek' | 'agy';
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
  agy: 'agy-cli',
};

const DEFAULT_AGY_PROXY_URL = 'http://127.0.0.1:7890';
const DEFAULT_AGY_TIMEOUT_MS = 180_000;
const DEFAULT_AGY_MODEL = 'gemini-4-hydrogen-low';

/**
 * 将 @google/genai 的 Schema（Type.OBJECT / nullable 等）转为标准 JSON Schema，
 * 供 `agy -p --json-schema` 使用。
 */
export function toStandardJsonSchema(input: any): any {
  if (!input || typeof input !== 'object') return input;
  if (Array.isArray(input)) return input.map(toStandardJsonSchema);

  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'nullable') continue;
    if (key === 'type' && typeof value === 'string') {
      out.type = value.toLowerCase();
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object') {
      const props: Record<string, any> = {};
      for (const [propKey, propVal] of Object.entries(value)) {
        props[propKey] = toStandardJsonSchema(propVal);
      }
      out.properties = props;
      continue;
    }
    if (key === 'items') {
      out.items = toStandardJsonSchema(value);
      continue;
    }
    out[key] = value;
  }
  if (input.nullable && typeof out.type === 'string') {
    out.type = [out.type, 'null'];
  }
  return out;
}

export function resolveAgyBinary(): string {
  const configured = `${process.env.AGY_BIN || ''}`.trim();
  if (configured) return configured;
  const localBin = join(homedir(), '.local', 'bin', 'agy');
  if (existsSync(localBin)) return localBin;
  return 'agy';
}

export function extractAgyOutput(
  stdout: string,
  hasSchema: boolean,
): { text?: string; error?: string; errorType?: AiErrorType } {
  const trimmed = `${stdout || ''}`.trim();
  if (!trimmed) {
    return { error: 'agy returned empty output', errorType: 'api' };
  }
  if (/Authentication required|Please sign in/i.test(trimmed)) {
    return {
      error: 'agy 未登录或登录态不可用，请先在终端完成 agy 登录',
      errorType: 'api',
    };
  }

  let envelope: any = null;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        envelope = JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        envelope = null;
      }
    }
  }

  if (envelope && typeof envelope === 'object') {
    if (envelope.is_error || envelope.error) {
      const msg =
        typeof envelope.error === 'string'
          ? envelope.error
          : envelope.error?.message || envelope.result || 'agy execution failed';
      return { error: String(msg), errorType: classifyAiError(msg) };
    }
    if (envelope.structured_output !== undefined && envelope.structured_output !== null) {
      return {
        text:
          typeof envelope.structured_output === 'string'
            ? envelope.structured_output
            : JSON.stringify(envelope.structured_output),
      };
    }
    if (typeof envelope.result === 'string') {
      const resultText = envelope.result.trim();
      return { text: hasSchema ? stripCodeFence(resultText) : resultText };
    }
    if (typeof envelope.response === 'string') {
      const respText = envelope.response.trim();
      return { text: hasSchema ? stripCodeFence(respText) : respText };
    }
    if (hasSchema && !('status' in envelope) && !('type' in envelope)) {
      return { text: JSON.stringify(envelope) };
    }
  }

  return { text: hasSchema ? stripCodeFence(trimmed) : trimmed };
}

function stripCodeFence(text: string): string {
  const match = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : text;
}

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
  onConversationId?: (conversationId: string) => void;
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

@Injectable()
export class AgyProvider {
  private readonly logger = new Logger(AgyProvider.name);

  async *generateStream(
    options: AiProviderOptions,
  ): AsyncGenerator<LlmStreamChunk> {
    const bin = resolveAgyBinary();
    const proxyUrl = `${
      process.env.AGY_PROXY_URL ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      DEFAULT_AGY_PROXY_URL
    }`.trim();
    const timeoutMs = Number(process.env.AGY_TIMEOUT_MS) || DEFAULT_AGY_TIMEOUT_MS;
    const timeoutSec = Math.max(10, Math.ceil(timeoutMs / 1000));
    const modelOverride =
      `${process.env.AGY_MODEL || ''}`.trim() ||
      (options.model && options.model !== MODEL_IDS.agy ? options.model : DEFAULT_AGY_MODEL);

    const noToolsHint =
      'Do not call any tools, do not search the web, and do not read/write files. Answer directly from your knowledge in a single response.';
    const promptParts = [noToolsHint];
    if (options.systemInstruction) promptParts.push(options.systemInstruction);
    promptParts.push(options.prompt);
    const promptText = promptParts.join('\n\n');

    const args = [
      '-p',
      promptText,
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--print-timeout',
      `${timeoutSec}s`,
      '--model',
      modelOverride,
    ];

    const hasEffortSuffix = /-(none|low|medium|high|xhigh|max)$/i.test(modelOverride);
    const effort = `${process.env.AGY_EFFORT || ''}`.trim();
    if (effort && !hasEffortSuffix) {
      args.push('--effort', effort);
    }

    if (options.schema) {
      args.push('--json-schema', JSON.stringify(toStandardJsonSchema(options.schema)));
    }

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HTTPS_PROXY: proxyUrl,
      HTTP_PROXY: proxyUrl,
      ALL_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      http_proxy: proxyUrl,
      all_proxy: proxyUrl,
    };

    const queue: LlmStreamChunk[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    let emittedText = false;
    let reportedConversationId = false;
    let buffer = '';
    let stderr = '';
    let rawStdout = '';

    const reportConversationId = (id: unknown) => {
      if (reportedConversationId || typeof id !== 'string') return;
      const trimmedId = id.trim();
      if (!trimmedId) return;
      reportedConversationId = true;
      options.onConversationId?.(trimmedId);
    };

    const push = (chunk: LlmStreamChunk) => {
      queue.push(chunk);
      if (notify) {
        const wake = notify;
        notify = null;
        wake();
      }
    };

    const handleLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let evt: any;
      try {
        evt = JSON.parse(trimmed);
      } catch {
        return;
      }

      if (evt?.event === 'init') {
        reportConversationId(evt?.conversation_id);
        return;
      }

      if (evt?.event === 'step_update') {
        reportConversationId(evt?.step_update?.conversation_id);
        // 有 json-schema 时，以 result.structured_output 为唯一可信输出，
        // 避免模型 step_update 里的 Markdown / ```json 围栏覆盖严格 JSON。
        if (!options.schema) {
          const delta = evt?.step_update?.text_delta;
          if (typeof delta === 'string' && delta.length > 0 && evt?.step_update?.step_type === 'agent_response') {
            emittedText = true;
            push({ text: delta });
          }
        }
        return;
      }

      if (evt?.event === 'result' && evt?.result) {
        const res = evt.result;
        reportConversationId(res.conversation_id);
        if (res.is_error || res.error || (res.status && res.status !== 'SUCCESS')) {
          const msg =
            typeof res.error === 'string'
              ? res.error
              : res.error?.message || res.status || 'agy execution failed';
          push({ error: String(msg), errorType: classifyAiError(msg) });
          return;
        }
        if (options.schema && res.structured_output !== undefined && res.structured_output !== null) {
          emittedText = true;
          push({
            text:
              typeof res.structured_output === 'string'
                ? res.structured_output
                : JSON.stringify(res.structured_output),
          });
          return;
        }
        if (!emittedText) {
          if (res.structured_output !== undefined && res.structured_output !== null) {
            emittedText = true;
            push({
              text:
                typeof res.structured_output === 'string'
                  ? res.structured_output
                  : JSON.stringify(res.structured_output),
            });
          } else if (typeof res.response === 'string' && res.response.trim()) {
            emittedText = true;
            push({ text: options.schema ? stripCodeFence(res.response.trim()) : res.response.trim() });
          } else if (typeof res.result === 'string' && res.result.trim()) {
            emittedText = true;
            push({ text: options.schema ? stripCodeFence(res.result.trim()) : res.result.trim() });
          }
        }
      }
    };

    const child = spawn(bin, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      this.logger.warn(`agy timed out after ${Math.round((timeoutMs + 5_000) / 1000)}s`);
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2_000).unref?.();
      push({
        error: `agy timed out after ${Math.round((timeoutMs + 5_000) / 1000)}s`,
        errorType: 'network',
      });
    }, timeoutMs + 5_000);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      rawStdout += text;
      buffer += text;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        handleLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      this.logger.error(`Failed to spawn agy (${bin}): ${err.message}`);
      push({
        error: `Failed to spawn agy (${bin}): ${err.message}`,
        errorType: classifyAiError(err),
      });
      done = true;
      push({ done: true });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (buffer.trim()) {
        handleLine(buffer);
        buffer = '';
      }
      if (code !== 0) {
        const combined = `${stderr || rawStdout}`.trim();
        if (/Authentication required|Please sign in/i.test(combined)) {
          push({
            error: 'agy 未登录或登录态不可用，请先在终端完成 agy 登录',
            errorType: 'api',
          });
        } else {
          this.logger.warn(`agy exited with code ${code}: ${combined.slice(0, 300)}`);
          push({
            error: combined || `agy exited with code ${code}`,
            errorType: classifyAiError(combined),
          });
        }
      } else if (!emittedText) {
        const parsed = extractAgyOutput(rawStdout, Boolean(options.schema));
        if (parsed.error) {
          push({ error: parsed.error, errorType: parsed.errorType || classifyAiError(parsed.error) });
        } else if (parsed.text) {
          push({ text: parsed.text });
        }
      }
      done = true;
      push({ done: true });
    });

    while (true) {
      if (queue.length === 0) {
        if (done) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
      while (queue.length > 0) {
        const item = queue.shift()!;
        yield item;
        if (item.error || item.done) {
          return;
        }
      }
    }
  }

  deleteConversation(conversationId: string): Promise<void> {
    const id = `${conversationId || ''}`.trim();
    if (!id) return Promise.resolve();
    const bin = resolveAgyBinary();
    const proxyUrl = `${
      process.env.AGY_PROXY_URL ||
      process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      DEFAULT_AGY_PROXY_URL
    }`.trim();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HTTPS_PROXY: proxyUrl,
      HTTP_PROXY: proxyUrl,
      ALL_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      http_proxy: proxyUrl,
      all_proxy: proxyUrl,
    };

    return new Promise((resolve) => {
      let stderr = '';
      const child = spawn(bin, ['conversations', 'clean', '--yes', id], {
        env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        this.logger.warn(`Failed to clean agy conversation ${id}: ${err.message}`);
        resolve();
      });
      child.on('close', (code) => {
        if (code !== 0) {
          this.logger.warn(`agy conversations clean ${id} exited with code ${code}: ${stderr.trim()}`);
        }
        resolve();
      });
    });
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
    private readonly agy?: AgyProvider,
    @InjectModel('User')
    private readonly userModel?: Model<any>,
  ) {}

  private isSupportedProvider(value: unknown): value is AiProviderType {
    return value === 'gemini' || value === 'deepseek' || value === 'agy';
  }

  private async resolveConfiguredProvider(userId?: string): Promise<AiProviderType | undefined> {
    if (!this.userModel) return undefined;
    if (userId && isValidObjectId(userId)) {
      const user = await this.userModel
        .findById(userId)
        .select('settings.aiSetting.provider')
        .lean();
      const configured = (user as any)?.settings?.aiSetting?.provider;
      if (this.isSupportedProvider(configured)) return configured;
    }
    const fallbackUser = await this.userModel
      .findOne({ 'settings.aiSetting.provider': { $in: ['gemini', 'deepseek', 'agy'] } })
      .select('settings.aiSetting.provider')
      .lean();
    const fallback = (fallbackUser as any)?.settings?.aiSetting?.provider;
    return this.isSupportedProvider(fallback) ? fallback : undefined;
  }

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
    if (provider === 'agy') {
      if (!this.agy) {
        throw new BadRequestException('AgyProvider is not configured');
      }
      return this.agy;
    }
    return this.gemini;
  }

  async *streamGenerate({
    provider,
    modelId,
    prompt,
    temperature,
    schema,
    onConversationId,
  }: {
    provider: AiProviderType;
    modelId: AiRecordDocument['modelId'];
    prompt: string;
    temperature?: number;
    schema?: object;
    onConversationId?: (conversationId: string) => void;
  }): AsyncGenerator<LlmStreamChunk> {
    const impl = this.getProvider(provider);

    try {
      for await (const chunk of impl.generateStream({
        model: modelId,
        prompt,
        schema,
        temperature: temperature ?? 0.2,
        onConversationId,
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

    const finishSuccess = async (content: string, agyConversationId?: string) => {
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
      // 仅在结果与业务关联数据全部落库后，才清理对应的 agy 会话记录
      if (params.provider === 'agy' && agyConversationId) {
        void this.agy?.deleteConversation?.(agyConversationId);
      }
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let fullText = '';
      let streamingStarted = false;
      let agyConversationId: string | undefined;

      try {
        // record 创建时即为 connecting；收到第一个 chunk 才代表连接已建立、开始生成
        for await (const chunk of this.streamGenerate({
          ...params,
          onConversationId: (id) => {
            agyConversationId = id;
          },
        })) {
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
            if (params.provider === 'agy' && agyConversationId) {
              void this.agy?.deleteConversation?.(agyConversationId);
            }
            return;
          }
          if (chunk.done) {
            const content = params.schema
              ? JSON.stringify(JSON.parse(stripCodeFence(fullText.trim())), null, 2)
              : fullText;
            await finishSuccess(content, agyConversationId);
            return;
          }
        }

        // 模型没抛 done 时兜底
        const content = params.schema
          ? JSON.stringify(JSON.parse(stripCodeFence(fullText.trim())), null, 2)
          : fullText;
        await finishSuccess(content, agyConversationId);
        return;
      } catch (err: any) {
        const message = `${err?.message || err || ''}`;
        if (STREAM_TRUNCATED_PATTERN.test(message)) {
          // 若主干 JSON 已经完整接收、仅末尾 SSE 元数据被截断，直接按成功落库
          if (params.schema && fullText.trim()) {
            try {
              const content = JSON.stringify(JSON.parse(fullText), null, 2);
              await finishSuccess(content, agyConversationId);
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
        if (params.provider === 'agy' && agyConversationId) {
          void this.agy?.deleteConversation?.(agyConversationId);
        }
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
    const configuredProvider = !params.modelId
      ? await this.resolveConfiguredProvider(params.userId || previous?.userId)
      : undefined;
    const provider = params.modelId || configuredProvider || previous?.provider || previous?.modelId || 'gemini';
    if (!this.isSupportedProvider(provider)) {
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
    const configuredProvider = !params.modelId
      ? await this.resolveConfiguredProvider(params.userId)
      : undefined;
    const provider = params.modelId || configuredProvider || 'gemini';
    if (!this.isSupportedProvider(provider)) {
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
  providers: [AiService, GeminiProvider, DeepSeekProvider, AgyProvider],
  exports: [AiService],
})
export class AiModule {}
