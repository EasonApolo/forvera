

// ==================== data schema ====================

export type DictionaryDefinition = {
  meaning: string
  /** 该词义的特殊读音（IPA，含斜杠），如某词性重音位移；无则省略 */
  phonetic?: string | null
  example: string
  exampleTranslation: string
  /** 该词义的通用分类路径（从大类到小类），类目名为 HTE 原生英文 */
  classification: string[]
  synonymsAnalysis: {
    term: string
    isOriginalWord: boolean
    usageShare: number
    usageContext: string
    note?: string
  }[]
}

export type DictionaryMeaning = {
  partOfSpeech: string
  definitions: DictionaryDefinition[]
}

export type DictionaryWordAnalysis = {
  isWordValid: boolean
  searchedWord: string
  canonicalWord: string
  invalidReason?: string | null
  /** 输入疑似拼写错误时模型推断的正确原形；无则为空 */
  correctedWord?: string | null
  word: string
  /** 主要音标：英式/美式（IPA，含斜杠）；相同时可只填一个 */
  pronunciation?: {
    british?: string | null
    american?: string | null
  } | null
  /** 全词最简洁释义，各词义用中文分号；分隔，如「铲子；黑桃花色；铲子挖掘」 */
  briefMeanings?: string | null
  rootAnalysis: {
    root: string
    rootMeaning: string
    etymologyStory: string
    cognates: {
      word: string
      explanation: string
    }[]
  }
  meanings: DictionaryMeaning[]
}


// ==================== API ====================

export namespace DictionaryDTO {
  export interface AnalyzeReq {
    word: string
    isRegenerate?: boolean
  }
}


export type DictionaryRecord = {
  _id?: string
  word: string
  root: string
  modelName: string
  analysis: DictionaryWordAnalysis
  createdAt?: string
  updatedAt?: string
}

export interface AnalyzeWordDTO {
  word: string;
  /** 是否跳过缓存强制重新查询 */
  isRegenerate?: boolean;
}
export interface AnalyzeWordResponse {
  word: string;
  /** 是否为有效单词 */
  isWord: boolean;
  data: DictionaryWordAnalysis
  /** temp数据没有recordId */
  recordId: string | null
}

export interface WordProficiencyInput {
  rememberCount?: number | null
  forgetCount?: number | null
  lastAction?: 'remember' | 'forget' | null
  lastReviewedAt?: string | number | Date | null
  createdAt?: string | number | Date | null
  now?: number
}

/**
 * 基于艾宾浩斯遗忘曲线的单词熟练度（0~100）：
 * 1. 基础掌握度 M = (1.6 * R + 0.3) / (1.6 * R + 2.0 * F + 1.0)
 *    - 记住权重更高（R=1 即约 73%，新词 30%）
 *    - 若曾记住又忘记（R > 0 && F > 0），施加遗忘惩罚 * 0.85^min(F, 3)
 *    - 若最近一次操作是「又忘了」（先记住再忘记），额外施加 * 0.60 重惩罚
 * 2. 记忆稳定性 S（天）= min(3650, 7 * 2.1^min(R, 12) / (1 + 1.2 * F)) * (回退惩罚 ? 0.5 : 1)
 * 3. 时间衰减 R(t) = exp(-t / S)，其中 t 为距上次复习（无复习则距创建时间）的天数
 * 4. 熟练度 = round(100 * M * R(t))
 */
export function calculateWordProficiency(input: WordProficiencyInput): number {
  const r = Math.max(0, Number(input.rememberCount) || 0)
  const f = Math.max(0, Number(input.forgetCount) || 0)
  const now = input.now ?? Date.now()

  const parseTs = (v: WordProficiencyInput['lastReviewedAt']): number => {
    if (!v) return 0
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0
    if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : 0
    const parsed = Date.parse(v)
    return Number.isFinite(parsed) ? parsed : 0
  }

  const refTs = parseTs(input.lastReviewedAt) || parseTs(input.createdAt) || now
  const elapsedDays = Math.max(0, Math.floor((now - refTs) / 86400000))

  const baseMastery = (1.6 * r + 0.3) / (1.6 * r + 2.0 * f + 1.0)
  const hasRelapsed = r > 0 && f > 0
  const isLatestForgetRelapse = hasRelapsed && input.lastAction === 'forget'
  const relapseMasteryFactor =
    (hasRelapsed ? Math.pow(0.85, Math.min(f, 3)) : 1) *
    (isLatestForgetRelapse ? 0.6 : 1)
  const mastery = baseMastery * relapseMasteryFactor

  const stability =
    Math.min(3650, (7 * Math.pow(2.1, Math.min(r, 12))) / (1 + 1.2 * f)) *
    (isLatestForgetRelapse ? 0.5 : 1)
  const retention = Math.exp(-elapsedDays / Math.max(0.5, stability))

  return Math.max(0, Math.min(100, Math.round(100 * mastery * retention)))
}