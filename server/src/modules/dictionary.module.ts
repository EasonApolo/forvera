import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  OnModuleDestroy,
  OnModuleInit,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model, Schema, Document } from 'mongoose';
import { Type, type Schema as GenAISchema } from '@google/genai';
import { Public } from '../guards/jwt-auth.guard';
import { OptionalParseIntPipe } from '../shared/parse-int.pipe';
import {
  calculateWordProficiency,
  DictionaryDTO,
  DictionaryRecord,
  DictionaryReviewAction,
  DictionaryWordAnalysis,
} from 'shared/types/dictionary';
import { Response } from 'express';
import { AiModule, AiService } from './ai.module';

const DICTIONARY_MODEL_NAME = 'DictionaryRecord';
const DICTIONARY_LEARNING_MODEL_NAME = 'DictionaryLearning';
const DICTIONARY_BIZ_ID = 'dictionary_look_up_word';

interface DictionaryDocument extends Document {
  word: string;
  aiRecordId: string;
  rememberCount?: number;
  forgetCount?: number;
  lastAction?: DictionaryReviewAction;
  lastReviewedAt?: Date;
  firstCompletedAt?: Date;
  autoRetried?: boolean;
  reviewLogs?: Array<{
    action: DictionaryReviewAction;
    at: Date;
    daysSinceFirst: number;
    note?: string;
  }>;
  classificationPaths?: string[][];
  createdAt?: Date;
  updatedAt?: Date;
}

const DictionarySchema = new Schema<DictionaryDocument>(
  {
    word: { type: String, required: true, unique: true },
    aiRecordId: { type: String, required: true, default: '' },
    rememberCount: { type: Number, default: 0 },
    forgetCount: { type: Number, default: 0 },
    lastAction: { type: String, enum: ['remember', 'vague', 'forgot', 'forget'] },
    lastReviewedAt: { type: Date },
    firstCompletedAt: { type: Date },
    autoRetried: { type: Boolean, default: false },
    reviewLogs: {
      type: [
        {
          _id: false,
          action: { type: String, enum: ['remember', 'vague', 'forgot'], required: true },
          at: { type: Date, required: true },
          daysSinceFirst: { type: Number, required: true, default: 0 },
          note: { type: String },
        },
      ],
      default: [],
    },
    classificationPaths: { type: [[String]], default: undefined },
  },
  {
    collection: 'dictionary',
    timestamps: true,
  },
);

interface DictionaryLearningDocument extends Document {
  word: string;
  createdAt?: Date;
  updatedAt?: Date;
}

const DictionaryLearningSchema = new Schema<DictionaryLearningDocument>(
  {
    word: { type: String, required: true, unique: true },
  },
  {
    collection: 'dictionarylearning',
    timestamps: true,
  },
);

const WordAnalysisSchema: GenAISchema = {
  type: Type.OBJECT,
  properties: {
    isWordValid: {
      type: Type.BOOLEAN,
      description: '输入是否为合法英文单词',
    },
    searchedWord: {
      type: Type.STRING,
      description: '用户输入词',
    },
    canonicalWord: {
      type: Type.STRING,
      description: '规范化原形词',
    },
    invalidReason: {
      type: Type.STRING,
      description: '非法输入时原因',
      nullable: true,
    },
    correctedWord: {
      type: Type.STRING,
      description:
        '输入疑似拼写错误且能高置信推断出本来的词时，填推断出的正确原形（小写）；否则留空',
      nullable: true,
    },
    word: {
      type: Type.STRING,
      description: '最终用于展示和入库的词形（与 canonicalWord 一致）',
    },
    pronunciation: {
      type: Type.OBJECT,
      description:
        '该词主要读音音标（IPA，含斜杠 /…/）；英音美音相同时可只填一个',
      nullable: true,
      properties: {
        british: {
          type: Type.STRING,
          description: '英式音标（IPA，含斜杠）；无可靠英音时留空',
          nullable: true,
        },
        american: {
          type: Type.STRING,
          description: '美式音标（IPA，含斜杠）；无可靠美音时留空',
          nullable: true,
        },
      },
    },
    briefMeanings: {
      type: Type.STRING,
      description:
        '全词最简洁中文释义的单行概括：按词义顺序用中文分号；分隔，不加词性标签、不加括号解释，如 spade → 铲子；黑桃花色；铲子挖掘',
      nullable: true,
    },
    rootAnalysis: {
      type: Type.OBJECT,
      description: '词根解析、词源演变故事及同根词',
      nullable: true,
      properties: {
        root: {
          type: Type.STRING,
          description:
            '用于同根词归类的小写英文词根/前后缀，不加连字符；若无独立词根，回退为 canonicalWord',
        },
        rootMeaning: {
          type: Type.STRING,
          description:
            '词根中文含义和来源说明；若无独立词根需注明原生词/拟声词/借词等',
        },
        etymologyStory: {
          type: Type.STRING,
          description: '通俗、有画面感且逻辑连贯的词源演变故事，帮助记忆',
        },
        cognates: {
          type: Type.ARRAY,
          description: '同根词列表',
          items: {
            type: Type.OBJECT,
            properties: {
              word: { type: Type.STRING, description: '同根词' },
              explanation: { type: Type.STRING, description: '简要中文释义' },
            },
            required: ['word', 'explanation'],
          },
        },
      },
      required: ['root', 'rootMeaning', 'etymologyStory', 'cognates'],
    },
    meanings: {
      type: Type.ARRAY,
      description: '词义列表（按词性分类：每个不重复的词性恰好一项，同词性的所有词义合并在该项的 definitions 里）',
      items: {
        type: Type.OBJECT,
        properties: {
          partOfSpeech: {
            type: Type.STRING,
            description: '词性，如 noun, verb, adjective；同一词性在整个列表中只允许出现一次',
          },
          definitions: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                meaning: {
                  type: Type.STRING,
                  description: '极简中文释义，禁止冗余括号解释',
                },
                phonetic: {
                  type: Type.STRING,
                  description:
                    '该词义的特殊读音音标（IPA，含斜杠），如某词性重音位移、个别词义异读；与主音标相同则无特殊读音，留空',
                  nullable: true,
                },
                classification: {
                  type: Type.ARRAY,
                  description:
                    '该词义在格拉斯哥英语历史分类词典（Historical Thesaurus of English）概念层级中的完整路径，类目名一律使用 HTE 原生英文名，严禁翻译成中文：第一层为三大主干（The external world/The mind/Society）之一，逐层细化到该概念真实所在的末端类目（HTE 末端类目通常在第 4~7 层，至少 4 层）；禁止使用被查词本身或其释义充当分类名，禁止生造 HTE 中不存在的层级',
                  items: {
                    type: Type.STRING,
                  },
                },
                example: { type: Type.STRING, description: '英文例句' },
                exampleTranslation: {
                  type: Type.STRING,
                  description: '例句中文翻译',
                },
                synonymsAnalysis: {
                  type: Type.ARRAY,
                  description:
                    '当前词义下的同义词与短语辨析（term 必须严格去重，不得重复；尽量全面覆盖该词义下的常见同义词与短语，通常 4~8 项）',
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      term: {
                        type: Type.STRING,
                        description:
                          '不重复的英文词或短语（同一词义的 synonymsAnalysis 中严禁出现相同 term）',
                      },
                      isOriginalWord: {
                        type: Type.BOOLEAN,
                        description: '是否原词',
                      },
                      usageShare: {
                        type: Type.NUMBER,
                        description: '该词义下使用率百分比',
                      },
                      usageContext: {
                        type: Type.STRING,
                        description: '语境差异',
                      },
                      note: { type: Type.STRING, description: '补充说明' },
                    },
                    required: [
                      'term',
                      'isOriginalWord',
                      'usageShare',
                      'usageContext',
                    ],
                  },
                },
              },
              required: [
                'meaning',
                'classification',
                'example',
                'exampleTranslation',
                'synonymsAnalysis',
              ],
            },
          },
        },
        required: ['partOfSpeech', 'definitions'],
      },
    },
  },
  required: [
    'isWordValid',
    'searchedWord',
    'canonicalWord',
    'word',
    'meanings',
    'pronunciation',
    'briefMeanings',
  ],
};

class DeleteWordDTO {
  word!: string;
}

@Injectable()
class DictionaryService implements OnModuleInit, OnModuleDestroy {
  static readonly ERROR_RETRY_INTERVAL_MS = 60 * 60 * 1000;
  private readonly logger = new Logger(DictionaryService.name);
  private errorRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private isRetryingErrorWord = false;

  constructor(
    @InjectModel(DICTIONARY_MODEL_NAME)
    private readonly dictionaryModel: Model<DictionaryDocument>,
    @InjectModel(DICTIONARY_LEARNING_MODEL_NAME)
    private readonly learningModel: Model<DictionaryLearningDocument>,
    private readonly aiService: AiService,
  ) {}

  onModuleInit() {
    void this.syncErrorRetryTimer().catch((err) => {
      this.logger.error('syncErrorRetryTimer on init failed', err);
    });
  }

  onModuleDestroy() {
    this.clearErrorRetryTimer();
  }

  hasErrorRetryTimer() {
    return this.errorRetryTimer !== null;
  }

  clearErrorRetryTimer() {
    if (this.errorRetryTimer) {
      clearTimeout(this.errorRetryTimer);
      this.errorRetryTimer = null;
    }
  }

  scheduleErrorRetryTimer(reset = false) {
    if (this.errorRetryTimer) {
      if (!reset) return;
      clearTimeout(this.errorRetryTimer);
      this.errorRetryTimer = null;
    }
    this.errorRetryTimer = setTimeout(() => {
      this.errorRetryTimer = null;
      void this.processOneErrorWord();
    }, DictionaryService.ERROR_RETRY_INTERVAL_MS);
    this.errorRetryTimer.unref?.();
  }

  resetErrorRetryTimerIfActive() {
    if (this.errorRetryTimer) {
      this.scheduleErrorRetryTimer(true);
    }
  }

  async findEarliestErrorWord(): Promise<string | null> {
    if (typeof this.dictionaryModel?.find !== 'function') return null;
    const rows = await this.dictionaryModel
      .find({}, { word: 1, aiRecordId: 1, createdAt: 1 })
      .sort({ createdAt: 1 })
      .lean();
    if (!rows.length) return null;

    const recordIds = rows.map((row) => row.aiRecordId).filter(Boolean);
    if (!recordIds.length) return null;

    const records =
      typeof (this.aiService as any)?.getRecordStatuses === 'function'
        ? await (this.aiService as any).getRecordStatuses(recordIds)
        : (await this.aiService?.getRecords?.(recordIds)) || [];
    const statusById = new Map<string, string>(
      records.map((rec: any) => [String(rec._id), rec.status]),
    );

    const earliest = rows.find(
      (row) => row.aiRecordId && statusById.get(String(row.aiRecordId)) === 'error',
    );
    return earliest?.word || null;
  }

  async syncErrorRetryTimer() {
    const earliest = await this.findEarliestErrorWord();
    if (earliest) {
      this.scheduleErrorRetryTimer(false);
    } else {
      this.clearErrorRetryTimer();
    }
  }

  async processOneErrorWord() {
    if (this.isRetryingErrorWord) return;
    this.isRetryingErrorWord = true;
    try {
      const targetWord = await this.findEarliestErrorWord();
      if (!targetWord) {
        this.clearErrorRetryTimer();
        return;
      }
      this.logger.log(`Retrying earliest error dictionary word: ${targetWord}`);
      const knownCategoryPaths = await this.getKnownCategoryPaths(30, targetWord);
      await this.aiService.runHeadless({
        bizId: DICTIONARY_BIZ_ID,
        question: targetWord,
        prompt: this.buildPrompt({ word: targetWord, knownCategoryPaths }),
        schema: WordAnalysisSchema,
        onStart: async (aiRecordId: string) => {
          await this.upsertAiLink(targetWord, aiRecordId);
        },
        onDone: async (aiRecordId: string, content: string) => {
          const adopted = await this.adoptAnalysis(targetWord, content, aiRecordId);
          await this.setAutoRetried(adopted.target || targetWord, true);
        },
      });
    } catch (err) {
      this.logger.error('Error retrying failed dictionary word', err);
    } finally {
      this.isRetryingErrorWord = false;
      await this.syncErrorRetryTimer().catch((err) => {
        this.logger.error('syncErrorRetryTimer after retry failed', err);
      });
    }
  }

  normalizeWord(word: string) {
    return word?.trim().toLowerCase() || '';
  }

  /**
   * 从任意文本（句子/段落/单词列表，中英文标点、空格、换行混排）中提取英文单词：
   * 连续字母序列、小写化、过滤 2 字母以下的碎片、去重
   */
  extractWords(text: string) {
    const tokens: string[] = `${text || ''}`.toLowerCase().match(/[a-z]+/g) || [];
    const deduped = Array.from(new Set(tokens.filter((token) => token.length >= 3)));
    return deduped.sort();
  }

  async addLearningWords(text: string) {
    const words = this.extractWords(text);
    if (!words.length) {
      return { success: true, addedCount: 0, total: await this.learningModel.countDocuments() };
    }

    // 已查过的词（在 dictionary 主表里）视为已学，不再进待学列表
    const queried = await this.dictionaryModel
      .find({ word: { $in: words } }, { word: 1 })
      .lean();
    const queriedSet = new Set(queried.map((row) => row.word.toLowerCase()));
    const toAdd = words.filter((word) => !queriedSet.has(word));

    let addedCount = 0;
    if (toAdd.length) {
      const result = await this.learningModel.bulkWrite(
        toAdd.map((word) => ({
          updateOne: {
            filter: { word },
            update: { $setOnInsert: { word } },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      addedCount = result.upsertedCount || 0;
    }

    return {
      success: true,
      addedCount,
      skippedQueried: words.length - toAdd.length,
      total: await this.learningModel.countDocuments(),
    };
  }

  async getLearningWords(limit = 100) {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const [items, total] = await Promise.all([
      this.learningModel.aggregate<{ word: string }>([{ $sample: { size: safeLimit } }]),
      this.learningModel.countDocuments(),
    ]);
    return {
      success: true,
      total,
      items: items.map((item) => ({ word: item.word })),
    };
  }

  async deleteLearningWord(word: string) {
    const normalized = this.normalizeWord(word);
    const deleted = await this.learningModel.deleteMany({ word: normalized });
    return {
      success: true,
      deletedCount: deleted.deletedCount || 0,
      total: await this.learningModel.countDocuments(),
    };
  }

  public buildPrompt({ word, knownCategoryPaths = [] }: { word: string; knownCategoryPaths?: string[] }) {
    const knownCategoriesBlock = knownCategoryPaths.length
      ? `\n  已有分类路径（跨词保持一致，语义匹配时优先复用，必要时才新增）：\n${knownCategoryPaths.map((path) => `  - ${path}`).join('\n')}\n`
      : '';

    const prompt = `你是一个严谨的英语词典分析助手。请分析输入的字符串："${word}"。

  严格遵守以下要求：
  1. 有效性与原形检查：
  - 若不是有效单词，isWordValid 设为 false。
  - 若输入是某词的变形（时态/复数/比较级等，如 added, buzzing, greatest）且本身没有独立含义，searchedWord 保留原输入，canonicalWord 返回原形（如 add, buzz, great），word 与 canonicalWord 一致，isWordValid 仍为 true。音标、释义、词根、分类等其余字段全部直接分析这个原形。
  - 若输入疑似拼写错误且你能高置信推断出本来的词（如 gretest → greatest、recieve → receive），isWordValid 设为 false，invalidReason 简述原因，correctedWord 填推断出的正确原形（小写），word 与 canonicalWord 都等于 correctedWord。音标、释义、词根、分类等其余字段全部直接分析这个正确词。
  - 若输入既不是有效单词，也没有高置信的相近词，correctedWord 留空，不要编造词条。

  2. 词义划分（参照 HTE）：
  - meanings 必须按词性去重分组：每个不重复的词性只对应一个 meanings 项，该词性的所有词义全部放进这一项的 definitions 数组；严禁同一词性出现多个 meanings 项（例如输出两个 noun、各含一条词义是错误的，应合并为一个 noun 项、definitions 里包含全部名词词义）。
  - 词义的数量与划分以 HTE 对该词的收录为准：HTE 将该词归入几个概念类目，就给出几个词义；每个词义的 classification 即对应该类目的路径。
  - 跳过 HTE 中标注为已废弃、古旧或仅限方言的用法（obsolete / archaic / dialectal）：例如 HTE 收录 4 个概念、其中 1 个已废弃，则只给出 3 个词义。
  - 词义划分必须稳定：同一单词的重复查询应得到相同的词义数量和划分，不要自行合并、拆分或新增 HTE 之外的概念。
  - 仅当某个现代主流用法在 HTE 中确实缺失时（如 HTE 出版后的新义）才补充该词义，并在释义中体现其现代性。

  3. 词根与演变故事：
  - root 是用于同根词归类的标识，只填小写英文字母，不要添加任何连字符、中文、括号或其他符号；前缀、后缀也不要加表示位置的连字符。
  - 原词与派生词必须使用完全相同的 root。例如 chop 和 chopper 的 root 都是 "chop"，不要把 chopper 写成 "chop-"。
  - 正确示例："chop"、"ad"、"vis"；错误示例："chop-"、"ad-"、"chop (切，砍)"。
  - 如果该单词没有独立词根（如 cat/dog、buzz、外来借词等），root 必须直接回退为 canonicalWord 的值（例如 buzz）。
  - rootMeaning 给出简短词源出处与原始含义。
  - etymologyStory 必须提供一段详细、通俗且有画面感的演变故事。若涉及词义转化（如具体器物含义如何演变为抽象含义），必须解释历史或文化背景中的逻辑链。
  - 当触发回退时，rootMeaning 需要明确说明“原生词/拟声词/借词，无独立词根”。
  - 同根词必须是对象数组，每项包含 word 与 explanation。
  - 若无相关派生词，cognates 返回空数组 []。

  4. 释义简洁性：
  - meaning 必须极简直白，严禁括号补充说明。

  4.5 音标与简洁释义：
  - pronunciation 给出该词的主要读音音标（IPA，含斜杠 /…/），英音美音分别填入 british/american；两者相同时可以只填一个，另一个留空。
  - 音标必须使用正确的 Unicode IPA 字符（如 ˈɪŋ），严禁输出乱码形式（如 ËˆÉªÅ‹，那是 UTF-8 被错误按 Windows-1252 解码的结果）。
  - 若某个词性（或某个词义）存在特殊读音，如名词/动词重音位移（record、present）、个别词义异读，则在该 definitions 项的 phonetic 中给出对应读音；无特殊读音的词义 phonetic 一律留空。大部分词应只有 pronunciation 一处音标。
  - briefMeanings 是全词最简洁释义的单行概括：按词义顺序用中文分号；分隔，不加词性标签、不加括号解释。示例：spade → 铲子；黑桃花色；铲子挖掘。

  5. 同义词层级：
  - 先按词性分类，再按词义分类。
  - 同义词辨析必须绑定在每个词义 definitions 的 synonymsAnalysis 中。
  - 严格去重：同一个 synonymsAnalysis 数组中每个条目的 term 必须唯一（忽略大小写），严禁出现重复的词或短语！尤其不能把原词输出两次，也不能把同一个词拆成两条不同语境的条目；原词本身只能出现 1 次（isOriginalWord 为 true），其余条目必须是与之不同的同义词或同义短语。
  - 数量与覆盖度：只要该词义存在多个常见表达，不要只列 1~2 个词就结束，应充分发散并筛选出 4~8 个最具代表性的不重复词与短语（若该概念在英语中确实极冷门、只有少数几个对应词则按实际给出），尽量同时覆盖：
    1) 日常高频词与通用表达；
    2) 书面、正式或专业语境用词；
    3) 常见的同义短语或动词搭配（例如“反驳”这一词义下，除了 refute、rebut，还应考虑 disprove、counter、contradict、dispute、debunk、argue against 等）。
  - 每个词义下必须包含原词本身、同义词和同义短语，usageShare 加和必须为 100；usageContext 需清晰区分各自在语域、语气或侧重点上的差异。
  - 如果 "${word}" 在它的某个词义下是小众词汇，则usageShare要以通用词汇为整体，例如chopper指一种特殊的摩托车，它的usageShare以所有摩托车作为整体，chopper仅占少数，motorcycle占大多数，而不是仅考虑chopper这一小类摩托车，被查询词在usageShare中不是最多的是合理的。

  6. 词义通用分类：
  - 每个词义（definitions 的每一项）都必须给出 classification：通用分类路径数组，参照格拉斯哥大学《格拉斯哥英语历史分类词典》（Historical Thesaurus of English, HTE）的概念层级。
  - 分类名必须使用 HTE 原生英文类目名，严禁翻译成中文或改写成中文译名，以保证跨词一致。
  - 第一层必须且只能是 HTE 的三大主干之一：The external world（自然界、物质、生物、空间、时间等）、The mind（感知、情感、思想、意志、认知、语言等）、Society（社会组织、法律、政治、经济、文化、技术、风俗等）。
  - 之后沿 HTE 概念树逐层细化，一直给到该概念真实所在的末端类目。HTE 的末端类目绝大多数位于第 4~7 层，禁止在第 3 层处截断；只有概念确实位于 HTE 上层节点时才允许更浅的路径。
  - 参照示例（真实 HTE 深度，注意类目名保持英文）：blacksmith => Society > Economy > Occupations and work > Craftsmen > Metal workers > Blacksmith（6 层）；anger => The mind > Emotion > Emotional states > Negative emotions > Anger（5 层）；harbor => The external world > Built environment > Buildings > Water transport structures > Harbor（5 层）。
  - 类目名保持英文原文，大小写遵循 HTE 通行写法（主干为 The external world / The mind / Society）；禁止使用被查词本身、其释义或例句内容充当分类名。
  - 一致性优先：若提供了「已有分类路径」，语义匹配时必须复用完全相同的路径（包括大小写与用词），不要为同一概念另造近义路径。${knownCategoriesBlock}
  - 多义词的不同词义可以归属不同分类路径；同一词的多个词义若语义相近，可共用同一路径。`;

    return prompt;
  }

  async setAutoRetried(word: string, value: boolean) {
    const normalized = this.normalizeWord(word);
    if (!normalized || typeof this.dictionaryModel.updateOne !== 'function') return;
    await this.dictionaryModel.updateOne(
      { word: normalized },
      { $set: { autoRetried: value } },
    );
  }

  async findByWord({ word }: { word: string }) {
    return this.dictionaryModel.findOne({ word });
  }

  private normalizeReviewLogs(
    logs?: DictionaryDocument['reviewLogs'],
  ): Array<{ action: DictionaryReviewAction; at: string; daysSinceFirst: number; note?: string }> {
    if (!Array.isArray(logs)) return [];
    return logs
      .filter(
        (item) =>
          item &&
          (item.action === 'remember' || item.action === 'vague' || item.action === 'forgot') &&
          item.at,
      )
      .map((item) => {
        const note =
          item.action === 'remember' && typeof item.note === 'string' && item.note.trim()
            ? item.note.trim()
            : undefined;
        return {
          action: item.action,
          at: new Date(item.at).toISOString(),
          daysSinceFirst: Math.max(0, Number(item.daysSinceFirst) || 0),
          ...(note ? { note } : {}),
        };
      });
  }

  private formatWordStats(
    normalized: string,
    doc?: Pick<
      DictionaryDocument,
      'reviewLogs' | 'lastAction' | 'lastReviewedAt' | 'firstCompletedAt' | 'createdAt'
    > | null,
  ) {
    const reviewLogs = this.normalizeReviewLogs(doc?.reviewLogs);
    const lastLog = reviewLogs.length ? reviewLogs[reviewLogs.length - 1] : null;
    const lastReviewedAt = lastLog?.at || (doc?.lastReviewedAt ? new Date(doc.lastReviewedAt).toISOString() : null);
    const firstCompletedAt = doc?.firstCompletedAt
      ? new Date(doc.firstCompletedAt).toISOString()
      : null;
    const createdAt = firstCompletedAt || (doc?.createdAt ? new Date(doc.createdAt).toISOString() : null);
    return {
      word: normalized,
      reviewLogs,
      reviewCount: reviewLogs.length,
      lastAction: lastLog?.action || null,
      lastReviewedAt,
      firstCompletedAt,
      createdAt,
      proficiency: calculateWordProficiency({
        reviewLogs,
        firstCompletedAt,
        createdAt,
      }),
    };
  }

  async getWordStats(word: string) {
    const normalized = this.normalizeWord(word);
    if (!normalized) return this.formatWordStats('');
    const doc = await this.dictionaryModel
      .findOne(
        { word: normalized },
        { word: 1, reviewLogs: 1, lastAction: 1, lastReviewedAt: 1, firstCompletedAt: 1, createdAt: 1 },
      )
      .lean();
    return this.formatWordStats(normalized, doc);
  }

  private toLocalDateKey(date: Date | string) {
    const d = new Date(date);
    if (!Number.isFinite(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  private async persistReviewLogs(
    normalized: string,
    logs: NonNullable<DictionaryDocument['reviewLogs']>,
  ) {
    const lastLog = logs.length ? logs[logs.length - 1] : null;
    const setPayload: Record<string, any> = { reviewLogs: logs };
    const unsetPayload: Record<string, any> = {};
    if (lastLog) {
      setPayload.lastAction = lastLog.action;
      setPayload.lastReviewedAt = lastLog.at;
    } else {
      unsetPayload.lastAction = '';
      unsetPayload.lastReviewedAt = '';
    }

    const update: Record<string, any> = { $set: setPayload };
    if (Object.keys(unsetPayload).length) {
      update.$unset = unsetPayload;
    }

    const doc = await this.dictionaryModel
      .findOneAndUpdate({ word: normalized }, update, { new: true })
      .lean();
    return this.formatWordStats(normalized, doc);
  }

  async reviewWord(
    word: string,
    options: {
      action: DictionaryReviewAction | null;
    },
  ) {
    const normalized = this.normalizeWord(word);
    if (!normalized) {
      throw new BadRequestException('word is required');
    }
    if (!options.action) {
      throw new BadRequestException('action is required');
    }
    const existing = await this.dictionaryModel
      .findOne(
        { word: normalized },
        { word: 1, reviewLogs: 1, firstCompletedAt: 1, createdAt: 1 },
      )
      .lean();
    if (!existing) {
      throw new BadRequestException('word not found');
    }

    const logs = Array.isArray(existing.reviewLogs) ? [...existing.reviewLogs] : [];
    const now = new Date();
    const firstTs = existing.firstCompletedAt
      ? new Date(existing.firstCompletedAt).getTime()
      : existing.createdAt
        ? new Date(existing.createdAt).getTime()
        : now.getTime();
    const daysSinceFirst = Math.max(0, Math.floor((now.getTime() - firstTs) / 86400000));
    const todayKey = this.toLocalDateKey(now);
    const sameDayIndex = logs.findIndex((item) => this.toLocalDateKey(item.at) === todayKey);
    const prevSameDay = sameDayIndex >= 0 ? logs[sameDayIndex] : null;
    const preservedNote =
      options.action === 'remember' &&
      prevSameDay?.action === 'remember' &&
      typeof prevSameDay.note === 'string' &&
      prevSameDay.note.trim()
        ? prevSameDay.note.trim()
        : undefined;
    const entry = {
      action: options.action,
      at: now,
      daysSinceFirst,
      ...(preservedNote ? { note: preservedNote } : {}),
    };

    if (sameDayIndex >= 0) {
      logs[sameDayIndex] = entry;
    } else {
      logs.push(entry);
    }

    return this.persistReviewLogs(normalized, logs);
  }

  async updateReviewNote(word: string, at: string, note?: string) {
    const normalized = this.normalizeWord(word);
    if (!normalized || !at) {
      throw new BadRequestException('word and at are required');
    }
    const existing = await this.dictionaryModel
      .findOne({ word: normalized }, { word: 1, reviewLogs: 1 })
      .lean();
    if (!existing) {
      throw new BadRequestException('word not found');
    }

    const targetIso = new Date(at).toISOString();
    const trimmed = typeof note === 'string' ? note.trim() : '';
    const logs = (Array.isArray(existing.reviewLogs) ? existing.reviewLogs : []).map((item) => {
      if (new Date(item.at).toISOString() !== targetIso) return item;
      if (item.action !== 'remember') return item;
      const next = {
        action: item.action,
        at: item.at,
        daysSinceFirst: item.daysSinceFirst,
      } as { action: DictionaryReviewAction; at: Date; daysSinceFirst: number; note?: string };
      if (trimmed) next.note = trimmed;
      return next;
    });
    return this.persistReviewLogs(normalized, logs);
  }

  async deleteReviewLog(word: string, at: string) {
    const normalized = this.normalizeWord(word);
    if (!normalized || !at) {
      throw new BadRequestException('word and at are required');
    }
    const existing = await this.dictionaryModel
      .findOne({ word: normalized }, { word: 1, reviewLogs: 1 })
      .lean();
    if (!existing) {
      throw new BadRequestException('word not found');
    }

    const targetIso = new Date(at).toISOString();
    const logs = (Array.isArray(existing.reviewLogs) ? existing.reviewLogs : []).filter(
      (item) => new Date(item.at).toISOString() !== targetIso,
    );
    return this.persistReviewLogs(normalized, logs);
  }

  async incrementForgetCount(word: string) {
    return this.reviewWord(word, { action: 'forgot' });
  }

  async upsertAiLink(
    word: string,
    aiRecordId: string,
    classificationPaths?: string[][],
  ) {
    const setPayload: Record<string, any> = { aiRecordId };
    const unsetPayload: Record<string, any> = { analysis: '', root: '' };
    if (classificationPaths !== undefined) {
      setPayload.classificationPaths = classificationPaths;
    } else {
      unsetPayload.classificationPaths = '';
    }
    return this.dictionaryModel.findOneAndUpdate(
      { word },
      { $set: setPayload, $unset: unsetPayload },
      { upsert: true, new: true },
    );
  }

  /**
   * 变形或拼写纠正时，这次生成的 ai record 继续有效。
   * 把同一个 aiRecordId 改挂到目标词上，并删掉输入词条。
   * 之后对目标词的 analyze 会带着这条 recordId 重连，不会新开生成。
   */
  resolveStoredWord(analysis?: Partial<DictionaryWordAnalysis> | null) {
    if (!analysis) return '';
    const raw = analysis.isWordValid
      ? analysis.word || analysis.canonicalWord || ''
      : analysis.correctedWord || '';
    return this.normalizeWord(raw);
  }

  async adoptAnalysis(
    queriedWord: string,
    content: string,
    aiRecordId: string,
    options?: { markFirstCompleted?: boolean },
  ) {
    const source = this.normalizeWord(queriedWord);
    if (!source || !aiRecordId) return { relinked: false, target: source };
    const shouldMarkFirstCompleted = options?.markFirstCompleted !== false;

    let analysis: DictionaryWordAnalysis | null = null;
    try {
      analysis = JSON.parse(content) as DictionaryWordAnalysis;
    } catch {
      analysis = null;
    }
    const paths = this.getClassificationPaths(content);
    const target = this.resolveStoredWord(analysis);
    const ensureFirstCompletedAt = async (wordToMark: string) => {
      if (!shouldMarkFirstCompleted) return;
      if (typeof this.dictionaryModel.updateOne !== 'function') return;
      await this.dictionaryModel.updateOne(
        {
          word: wordToMark,
          $or: [
            { firstCompletedAt: { $exists: false } },
            { firstCompletedAt: null },
          ],
        },
        { $set: { firstCompletedAt: new Date() } },
      );
    };

    if (!target || target === source) {
      if (typeof this.dictionaryModel.updateOne === 'function') {
        await this.dictionaryModel.updateOne(
          { word: source },
          { $set: { classificationPaths: paths } },
        );
      }
      await ensureFirstCompletedAt(source);
      return { relinked: false, target: source };
    }

    await this.upsertAiLink(target, aiRecordId, paths);
    await ensureFirstCompletedAt(target);
    await this.dictionaryModel.deleteMany({ word: source });
    try {
      await this.deleteLearningWord(target);
    } catch (error) {
      console.error('delete learning word failed', error);
    }
    return { relinked: true, target };
  }

  async getAiRecords(recordIds: string[]) {
    const records = await this.aiService.getRecords(recordIds);
    return new Map(records.map((record) => [String(record._id), record]));
  }

  getRoot(content?: string) {
    if (!content) return '';
    try {
      return `${(JSON.parse(content) as DictionaryWordAnalysis).rootAnalysis?.root || ''}`
        .trim()
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
    } catch {
      return '';
    }
  }

  private isSubsequence(text: string, pattern: string) {
    let i = 0;
    let j = 0;
    while (i < text.length && j < pattern.length) {
      if (text[i] === pattern[j]) {
        j++;
      }
      i++;
    }
    return j === pattern.length;
  }

  private getMatchRank(wordLower: string, keywordLower: string) {
    if (!keywordLower) return 0;
    if (wordLower.startsWith(keywordLower)) return 0;
    if (wordLower.includes(keywordLower)) return 1;
    if (this.isSubsequence(wordLower, keywordLower)) return 2;
    return 3;
  }

  async deleteWord(dto: DeleteWordDTO) {
    const word = `${dto?.word || ''}`.trim();
    if (!word) {
      throw new BadRequestException('word is required');
    }

    const deleted = await this.dictionaryModel.deleteMany({ word: word.toLowerCase() });

    return {
      success: true,
      deletedCount: deleted.deletedCount || 0,
      tempCleared: false,
    };
  }

  async searchWords(keyword: string, limit = 20) {
    const normalized = `${keyword || ''}`.trim().toLowerCase();
    const cleanNormalized = normalized.replace(/['’‘\s]+/g, '');
    const safeLimit = Math.min(Math.max(limit, 1), 50);

    const rows = await this.dictionaryModel
      .find({}, { word: 1, updatedAt: 1, createdAt: 1 })
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(500)
      .lean();

    const dedup = new Map<string, any>();
    for (const row of rows) {
      const wordLower = row.word.toLowerCase();
      if (dedup.has(wordLower)) continue;
      dedup.set(wordLower, row);
    }

    const hasQuery = Boolean(normalized || cleanNormalized);
    const ranked = Array.from(dedup.values())
      .map((row) => {
        const wordLower = row.word.toLowerCase();
        const rawRank = normalized ? this.getMatchRank(wordLower, normalized) : 3;
        const cleanRank =
          cleanNormalized && cleanNormalized !== normalized
            ? this.getMatchRank(wordLower, cleanNormalized)
            : 3;
        const rank = hasQuery ? Math.min(rawRank, cleanRank) : 0;
        const matchedQuery = cleanRank < rawRank ? cleanNormalized : normalized;
        return {
          row,
          rank,
          index: matchedQuery ? wordLower.indexOf(matchedQuery) : 0,
          ts: row.updatedAt ? row.updatedAt.getTime() : 0,
        };
      })
      .filter((item) => (hasQuery ? item.rank < 3 : true))
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.index !== b.index) return a.index - b.index;
        return b.ts - a.ts;
      })
      .slice(0, normalized ? safeLimit : Math.min(safeLimit, 5));

    return {
      success: true,
      items: ranked.map(({ row }) => ({
        _id: String(row._id),
        word: row.word,
        wordLower: row.word.toLowerCase(),
        updatedAt: row.updatedAt ? row.updatedAt.toISOString() : undefined,
      })) as Partial<DictionaryRecord>[],
    };
  }

  async getRecent(limit = 20) {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const rows = await this.dictionaryModel
      .find({}, { word: 1, aiRecordId: 1, createdAt: 1, updatedAt: 1 })
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .lean();
    const records = await this.getAiRecords(rows.map((row) => row.aiRecordId));

    return {
      success: true,
      items: rows.map(
        (row) =>
          ({
            _id: String(row._id),
            word: row.word,
            wordLower: row.word.toLowerCase(),
            root: this.getRoot(records.get(row.aiRecordId)?.content),
            modelName: records.get(row.aiRecordId)?.modelId,
            createdAt: row.createdAt ? row.createdAt.toISOString() : undefined,
            updatedAt: row.updatedAt ? row.updatedAt.toISOString() : undefined,
          }) as Partial<DictionaryRecord>,
      ),
    };
  }

  /** 从分析内容里提取该词所有词义的分类路径（去重，路径截断到 5 层） */
  getClassificationPaths(content?: string): string[][] {
    if (!content) return [];
    try {
      const analysis = JSON.parse(content) as DictionaryWordAnalysis;
      const paths = new Set<string>();
      for (const meaning of analysis.meanings || []) {
        for (const definition of meaning.definitions || []) {
          const path = (definition.classification || [])
            .map((label) => `${label}`.trim())
            .filter(Boolean)
            .slice(0, 5);
          if (path.length >= 1) paths.add(JSON.stringify(path));
        }
      }
      return Array.from(paths).map((path) => JSON.parse(path) as string[]);
    } catch {
      return [];
    }
  }

  /**
   * 动态从词汇表生成多层级分类树（不落单独的表，保证与词汇数据始终一致）。
   * 每个词按其所有词义的分类路径挂到对应叶子节点；没有分类信息的老数据进「未分类」。
   */
  async getCategoryGroups(excludeWord?: string) {
    const rows = await this.dictionaryModel
      .find(
        {},
        {
          word: 1,
          aiRecordId: 1,
          updatedAt: 1,
          createdAt: 1,
          reviewLogs: 1,
          lastAction: 1,
          lastReviewedAt: 1,
          firstCompletedAt: 1,
          autoRetried: 1,
          classificationPaths: 1,
        },
      )
      .sort({ createdAt: -1 })
      .lean();

    const latestByWord = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const wordLower = row.word.toLowerCase();
      if (excludeWord && wordLower === excludeWord.toLowerCase()) continue;
      if (latestByWord.has(wordLower)) continue;
      latestByWord.set(wordLower, row);
    }

    const uncachedRows = Array.from(latestByWord.values()).filter(
      (row) => !Array.isArray(row.classificationPaths),
    );
    const records = uncachedRows.length
      ? await this.getAiRecords(uncachedRows.map((row) => row.aiRecordId))
      : new Map();
    const backfillOps: Array<{
      updateOne: { filter: { _id: any }; update: { $set: { classificationPaths: string[][] } } };
    }> = [];

    interface WordEntry {
      word: string;
      createdAt?: string;
      updatedAt?: string;
      reviewCount: number;
      proficiency: number;
      autoRetried: boolean;
    }
    const toIso = (value?: Date) => {
      if (!value) return undefined;
      const time = new Date(value).getTime();
      return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
    };
    const now = Date.now();
    const entryFor = (row: (typeof rows)[number]): WordEntry => {
      const reviewLogs = this.normalizeReviewLogs(row.reviewLogs);
      const createdAt = toIso(row.createdAt || row.updatedAt);
      const firstCompletedAt = toIso(row.firstCompletedAt) || createdAt;
      return {
        word: row.word,
        createdAt,
        updatedAt: toIso(row.updatedAt || row.createdAt),
        reviewCount: reviewLogs.length,
        proficiency: calculateWordProficiency({
          reviewLogs,
          firstCompletedAt,
          createdAt,
          now,
        }),
        autoRetried: !!row.autoRetried,
      };
    };

    interface CategoryNode {
      label: string;
      words: Map<string, WordEntry>;
      children: Map<string, CategoryNode>;
    }
    const makeNode = (label: string): CategoryNode => ({
      label,
      words: new Map(),
      children: new Map(),
    });
    const rootNode = makeNode('');
    const unclassified = new Map<string, WordEntry>();

    for (const row of latestByWord.values()) {
      let paths: string[][];
      if (Array.isArray(row.classificationPaths)) {
        paths = row.classificationPaths;
      } else {
        paths = this.getClassificationPaths(records.get(row.aiRecordId)?.content);
        if (row._id && records.has(row.aiRecordId)) {
          backfillOps.push({
            updateOne: {
              filter: { _id: row._id },
              update: { $set: { classificationPaths: paths } },
            },
          });
        }
      }
      const entry = entryFor(row);
      if (!paths.length) {
        unclassified.set(row.word.toLowerCase(), entry);
        continue;
      }
      for (const path of paths) {
        let node = rootNode;
        for (const label of path) {
          let child = node.children.get(label);
          if (!child) {
            child = makeNode(label);
            node.children.set(label, child);
          }
          node = child;
        }
        node.words.set(row.word.toLowerCase(), entry);
      }
    }

    const toTreeNode = (node: CategoryNode) => {
      const children = Array.from(node.children.values())
        .map(toTreeNode)
        .sort((a, b) => {
          if (b.count !== a.count) return b.count - a.count;
          return a.label.localeCompare(b.label, 'en');
        });
      return {
        label: node.label,
        count: node.words.size + children.reduce((sum, child) => sum + child.count, 0),
        words: Array.from(node.words.entries())
          .sort((a, b) => a[1].word.localeCompare(b[1].word, 'en'))
          .map(([wordLower, entry]) => ({
            word: entry.word,
            wordLower,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
            reviewCount: entry.reviewCount,
            proficiency: entry.proficiency,
            autoRetried: entry.autoRetried,
          })),
        children,
      };
    };

    const items = Array.from(rootNode.children.values())
      .map(toTreeNode)
      .sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        return a.label.localeCompare(b.label, 'en');
      });

    if (unclassified.size) {
      items.push({
        label: '未分类',
        count: unclassified.size,
        words: Array.from(unclassified.entries())
          .map(([wordLower, entry]) => ({
            word: entry.word,
            wordLower,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
            reviewCount: entry.reviewCount,
            proficiency: entry.proficiency,
            autoRetried: entry.autoRetried,
          }))
          .sort((a, b) => a.word.localeCompare(b.word, 'en')),
        children: [],
      });
    }

    if (backfillOps.length && typeof this.dictionaryModel.bulkWrite === 'function') {
      void this.dictionaryModel.bulkWrite(backfillOps).catch((err) => {
        console.error('backfill classificationPaths failed', err);
      });
    }

    return {
      success: true,
      wordCount: latestByWord.size,
      items,
    };
  }

  /** 取分类树中 HTE 体系（三大主干）的完整路径（按词数降序）喂给 prompt，让新查询优先复用已有类目；excludeWord 用于排除被查词自身，避免复用锁定旧路径 */
  async getKnownCategoryPaths(limit = 30, excludeWord?: string) {
    const HTE_TRUNKS = ['the external world', 'the mind', 'society'];
    const { items } = await this.getCategoryGroups(excludeWord);
    const paths: { path: string; count: number }[] = [];
    const walk = (
      nodes: { label: string; count: number; words: unknown[]; children: unknown[] }[],
      prefix: string[],
    ) => {
      for (const node of nodes) {
        const path = [...prefix, node.label];
        if (node.words.length) {
          paths.push({ path: path.join('/'), count: node.count });
        }
        walk(node.children as typeof nodes, path);
      }
    };
    walk(
      items.filter((item: { label: string }) =>
        HTE_TRUNKS.includes(item.label.trim().toLowerCase()),
      ),
      [],
    );
    return paths
      .sort((a, b) => b.count - a.count)
      .slice(0, limit)
      .map((item) => item.path);
  }
}

@Controller('api/dictionary')
class DictionaryController {
  constructor(
    private readonly dictionaryService: DictionaryService,
    private readonly aiService: AiService,
  ) {}

  @Public()
  @Post('analyze')
  async analyze(@Body() data: DictionaryDTO.AnalyzeReq, @Res() res: Response) {
    const word = this.dictionaryService.normalizeWord(data.word);
    if (!word) {
      throw new BadRequestException('word is required');
    }

    const saved = await this.dictionaryService.findByWord({ word });
    const existingRecord = saved?.aiRecordId
      ? await this.aiService.getRecord(saved.aiRecordId)
      : null;
    const wasAlreadyDone = existingRecord?.status === 'done';
    if (saved?.autoRetried && wasAlreadyDone && !data.isRegenerate) {
      await this.dictionaryService.setAutoRetried(word, false);
    }
    // 已完成的旧记录如果本身是错拼/变形，打开时直接改挂到目标词，不再生成；不覆写历史词的 firstCompletedAt
    if (
      !data.isRegenerate &&
      wasAlreadyDone &&
      existingRecord.content &&
      saved?.aiRecordId
    ) {
      await this.dictionaryService.adoptAnalysis(word, existingRecord.content, saved.aiRecordId, {
        markFirstCompleted: false,
      });
    }
    const knownCategoryPaths = await this.dictionaryService.getKnownCategoryPaths(30, word);
    await this.aiService.stream({
      recordId: existingRecord ? saved.aiRecordId : undefined,
      regenerate: !!data.isRegenerate,
      bizId: DICTIONARY_BIZ_ID,
      question: word,
      prompt: this.dictionaryService.buildPrompt({ word, knownCategoryPaths }),
      schema: WordAnalysisSchema,
      res,
      onStart: async (aiRecordId: string) => {
        this.dictionaryService.resetErrorRetryTimerIfActive();
        await this.dictionaryService.upsertAiLink(word, aiRecordId);
      },
      onDone: async (aiRecordId: string, content: string) => {
        await this.dictionaryService.adoptAnalysis(word, content, aiRecordId, {
          markFirstCompleted: !wasAlreadyDone,
        });
        await this.dictionaryService.syncErrorRetryTimer();
      },
      onError: () => {
        this.dictionaryService.scheduleErrorRetryTimer(false);
      },
    });
    // 查过的词视为已学，从待学列表移除（失败不影响查询结果）
    try {
      await this.dictionaryService.deleteLearningWord(word);
    } catch (e) {
      console.error('delete learning word failed', e);
    }
  }

  @Public()
  @Post('delete')
  async delete(@Body() dto: DeleteWordDTO) {
    return this.dictionaryService.deleteWord(dto);
  }

  @Public()
  @Get('stats')
  async stats(@Query('word') word: string) {
    return this.dictionaryService.getWordStats(word || '');
  }

  @Public()
  @Post('forget')
  async forget(@Body() dto: { word?: string }) {
    return this.dictionaryService.incrementForgetCount(dto?.word || '');
  }

  @Public()
  @Post('review')
  async review(
    @Body()
    dto: {
      word?: string;
      action?: DictionaryReviewAction | null;
    },
  ) {
    const action =
      dto?.action === 'remember' || dto?.action === 'vague' || dto?.action === 'forgot'
        ? dto.action
        : null;
    return this.dictionaryService.reviewWord(dto?.word || '', { action });
  }

  @Public()
  @Post('review/delete')
  async deleteReview(@Body() dto: { word?: string; at?: string }) {
    return this.dictionaryService.deleteReviewLog(dto?.word || '', dto?.at || '');
  }

  @Public()
  @Post('review/note')
  async updateReviewNote(@Body() dto: { word?: string; at?: string; note?: string }) {
    return this.dictionaryService.updateReviewNote(
      dto?.word || '',
      dto?.at || '',
      dto?.note,
    );
  }

  @Public()
  @Get('recent')
  async recent(
    @Query('limit', new OptionalParseIntPipe()) limit: number | undefined,
  ) {
    return this.dictionaryService.getRecent(limit);
  }

  @Public()
  @Get('search')
  async search(
    @Query('q') q: string,
    @Query('limit', new OptionalParseIntPipe()) limit: number | undefined,
  ) {
    return this.dictionaryService.searchWords(q, limit);
  }

  @Public()
  @Get('categories')
  async categories() {
    return this.dictionaryService.getCategoryGroups();
  }

  @Public()
  @Get('learning')
  async learning(
    @Query('limit', new OptionalParseIntPipe()) limit: number | undefined,
  ) {
    return this.dictionaryService.getLearningWords(limit);
  }

  @Public()
  @Post('learning/add')
  async addLearning(@Body() data: { text?: string }) {
    return this.dictionaryService.addLearningWords(`${data?.text || ''}`);
  }

  @Public()
  @Post('learning/delete')
  async deleteLearning(@Body() dto: DeleteWordDTO) {
    return this.dictionaryService.deleteLearningWord(dto?.word || '');
  }
}

@Module({
  imports: [
    AiModule,
    MongooseModule.forFeature([
      { name: DICTIONARY_MODEL_NAME, schema: DictionarySchema },
      { name: DICTIONARY_LEARNING_MODEL_NAME, schema: DictionaryLearningSchema },
    ]),
  ],
  controllers: [DictionaryController],
  providers: [DictionaryService],
})
export class DictionaryModule {}
