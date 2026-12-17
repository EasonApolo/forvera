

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

export type DictionaryReviewAction = 'remember' | 'vague' | 'forgot'

export interface DictionaryReviewLog {
  action: DictionaryReviewAction
  at: string | number | Date
  daysSinceFirst?: number
  note?: string
}

export interface WordProficiencyInput {
  reviewLogs?: DictionaryReviewLog[] | null
  firstCompletedAt?: string | number | Date | null
  createdAt?: string | number | Date | null
  now?: number
}

const INITIAL_PROFICIENCY = 60
const INITIAL_STABILITY_DAYS = 10

function parseTimestamp(v: string | number | Date | null | undefined): number {
  if (!v) return 0
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : 0
  const parsed = Date.parse(v)
  return Number.isFinite(parsed) ? parsed : 0
}

export interface DictionaryProficiencyStep {
  action: DictionaryReviewAction
  at: string
  daysSinceFirst: number
  note?: string
  proficiencyBefore: number
  proficiencyAfter: number
  delta: number
}

export interface WordProficiencyTimelineResult {
  proficiency: number
  steps: DictionaryProficiencyStep[]
}

/**
 * 基于复习流水（操作类型 + 时间间隔）与艾宾浩斯遗忘曲线计算单词熟练度（0~100）及每一步变化明细：
 * - 新词默认熟练度 60，初始稳定性 10 天
 * - 时间衰减：每经过整天 Δd，P = P * exp(-(Δd * decaySpeed) / S)
 *   - 最近连续 2 次及以上「真记住了！」：decaySpeed = 1/10（极慢衰减）
 *   - 最近 1 次为「真记住了！」：decaySpeed = 1/3（慢速衰减）
 *   - 其他情况（新词 / 好像记得 / 完全忘了）：decaySpeed = 1（正常衰减）
 * - 真记住了！(remember)：大幅拉升 P = P + (100 - P) * 0.89（如 10 -> 90），间隔越久稳定性增益越大
 * - 好像记得 (vague)：平滑反向映射 P = clamp(73 - 0.29 * P, 40, 72)
 *   （低熟练度正向提升：10 -> 70, 40 -> 61；高熟练度反向惩罚：80 -> 50, 90 -> 47）
 * - 完全忘了 (forgot)：平滑反向映射 P = clamp(45 - 0.4 * P, 5, 45)
 *   （极低熟练度因重新查词复习反而提升至中低区：10 -> 41, 20 -> 37；高熟练度重罚：60 -> 21, 90 -> 9）
 */
export function calculateWordProficiencyTimeline(
  input: WordProficiencyInput,
): WordProficiencyTimelineResult {
  const now = input.now ?? Date.now()
  const baseTs =
    parseTimestamp(input.firstCompletedAt) || parseTimestamp(input.createdAt) || now

  let proficiency = INITIAL_PROFICIENCY
  let stability = INITIAL_STABILITY_DAYS
  let consecutiveRemember = 0
  let prevTs = baseTs
  const steps: DictionaryProficiencyStep[] = []

  const getDecaySpeed = () =>
    consecutiveRemember >= 2 ? 0.1 : consecutiveRemember === 1 ? 1 / 3 : 1

  const logs = Array.isArray(input.reviewLogs)
    ? [...input.reviewLogs]
        .map((log) => ({
          action: log.action,
          ts: parseTimestamp(log.at),
          daysSinceFirst: log.daysSinceFirst,
          note: typeof log.note === 'string' && log.note.trim() ? log.note.trim() : undefined,
        }))
        .filter((log) => log.ts > 0)
        .sort((a, b) => a.ts - b.ts)
    : []

  for (const log of logs) {
    const elapsedDays = Math.max(0, Math.floor((log.ts - prevTs) / 86400000))
    if (elapsedDays > 0) {
      proficiency = proficiency * Math.exp(-(elapsedDays * getDecaySpeed()) / stability)
    }
    const proficiencyBefore = Math.max(0, Math.min(100, Math.round(proficiency)))

    if (log.action === 'remember') {
      proficiency = proficiency + (100 - proficiency) * 0.89
      consecutiveRemember += 1
      if (elapsedDays >= 1) {
        const spacingBonus = 1.8 + 0.5 * Math.min(1, elapsedDays / stability)
        stability = Math.min(3650, stability * spacingBonus)
      } else {
        stability = Math.min(3650, stability * 1.15)
      }
    } else if (log.action === 'vague') {
      consecutiveRemember = 0
      const prevP = proficiency
      proficiency = Math.max(40, Math.min(72, 73 - 0.29 * prevP))
      if (prevP < 57) {
        if (elapsedDays >= 1) {
          stability = Math.min(3650, stability * 1.15)
        }
      } else {
        stability = Math.max(3, stability * 0.8)
      }
    } else if (log.action === 'forgot') {
      consecutiveRemember = 0
      const prevP = proficiency
      proficiency = Math.max(5, Math.min(45, 45 - 0.4 * prevP))
      if (prevP < 32) {
        stability = Math.max(5, stability * 0.7)
      } else {
        stability = Math.max(3, stability * 0.35)
      }
    }

    const proficiencyAfter = Math.max(0, Math.min(100, Math.round(proficiency)))
    steps.push({
      action: log.action,
      at: new Date(log.ts).toISOString(),
      daysSinceFirst: Math.max(
        0,
        typeof log.daysSinceFirst === 'number'
          ? log.daysSinceFirst
          : Math.floor((log.ts - baseTs) / 86400000),
      ),
      ...(log.action === 'remember' && log.note ? { note: log.note } : {}),
      proficiencyBefore,
      proficiencyAfter,
      delta: proficiencyAfter - proficiencyBefore,
    })

    prevTs = log.ts
  }

  const tailDays = Math.max(0, Math.floor((now - prevTs) / 86400000))
  if (tailDays > 0) {
    proficiency = proficiency * Math.exp(-(tailDays * getDecaySpeed()) / stability)
  }

  return {
    proficiency: Math.max(0, Math.min(100, Math.round(proficiency))),
    steps,
  }
}

export function calculateWordProficiency(input: WordProficiencyInput): number {
  return calculateWordProficiencyTimeline(input).proficiency
}