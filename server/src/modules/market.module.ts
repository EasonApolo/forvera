import {
  Module,
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  BadRequestException,
} from '@nestjs/common'
import { Injectable } from '@nestjs/common'
import { MongooseModule, InjectModel } from '@nestjs/mongoose'
import { Schema, Model, Document } from 'mongoose'
import { Public, Roles } from 'src/guards/jwt-auth.guard'
import { UsersModule, UserService } from './user.module'
import type {
  MarketChartResult,
  MarketItem,
  MarketQuote,
  MarketSearchResult,
  StockCatalog,
  StockComment,
} from 'shared/types/stock'

/**
 * 腾讯行情接口（免费、直连、无需代理）
 * - 搜索: https://smartbox.gtimg.cn/s3/?v=2&q=关键词&t=all
 *   返回 v_hint="market~code~名称~拼音~类型^..."，类型 GP=股票
 * - K线: https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=usAAPL.OQ,week,,,52,qfq
 *   返回 [日期,开,收,高,低,量]（注意开收顺序），A股前复权数据在 qfqweek 键下
 */
const TENCENT_SEARCH_URL = 'https://smartbox.gtimg.cn/s3/'
const TENCENT_KLINE_URL = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get'
const KLINE_COUNTS: Record<string, number> = {
  '3mo': 60, // 60 个交易日日K
  '1y': 52, // 52 周周线
  '10y': 120, // 10 年月线
}

async function fetchTencentText(url: string) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' } as any,
  })
  if (!response.ok) {
    throw new BadRequestException(`腾讯行情请求失败：${response.status}`)
  }
  return response.text()
}

@Injectable()
export class MarketService {
  private chartCache = new Map<string, { expiresAt: number; data: MarketChartResult }>()

  private getCacheKey(symbol: string, range: string, count?: number) {
    return `${symbol}#${range}#${count ?? ''}`
  }

  async searchSymbols(query: string): Promise<MarketSearchResult[]> {
    if (!query.trim()) {
      return []
    }
    const text = await fetchTencentText(
      `${TENCENT_SEARCH_URL}?v=2&q=${encodeURIComponent(query.trim())}&t=all`
    )
    // v_hint="us~aapl.oq~苹果~pg~GP^..."，名称带 \uXXXX 字面转义
    const match = text.match(/v_hint="([^"]*)"/)
    if (!match || !match[1]) {
      return []
    }
    const decodeUnicode = (s: string) => {
      try {
        return JSON.parse(`"${s}"`)
      } catch {
        return s
      }
    }
    // 腾讯类型码 → 展示类型
    const TYPE_MAP: Record<string, string> = {
      GP: '股票',
      'GP-A': '股票',
      ETF: 'ETF',
      'QDII-ETF': 'ETF',
      ZS: '指数',
      LOF: '基金',
      FUND: '基金',
      JJ: '基金',
    }
    return match[1]
      .split('^')
      .map(record => record.split('~'))
      .filter(fields => fields.length >= 5)
      .map(([market, code, name, , type]) => ({
        market,
        code,
        name: decodeUnicode(name),
        type,
      }))
      .filter(item => ['us', 'hk', 'sh', 'sz'].includes(item.market) && TYPE_MAP[item.type])
      // 美股指数（usIXIC/usNDX 等）腾讯 K 线接口只回最新 1 条，无历史数据，搜出来也画不了图
      .filter(item => !(item.market === 'us' && item.type === 'ZS'))
      .map(item => ({
        // 统一编码：usAAPL.OQ / hk00700 / sh600519（前缀小写，代码大写）
        symbol: `${item.market}${item.code.toUpperCase()}`,
        name: item.name,
        type: TYPE_MAP[item.type],
      }))
      .slice(0, 18)
  }

  async fetchChart(symbol: string, range: string, count?: number): Promise<MarketChartResult> {
    // 腾讯代码区分大小写（usAAPL.OQ），不做 upper 归一化
    const normalized = symbol.trim()
    if (!normalized) {
      throw new BadRequestException('symbol 不能为空')
    }
    // 数据条数：客户端可在设置里调整，限制在 10~800，缺省用默认值
    const defaultCount = KLINE_COUNTS[range] || 52
    const requested = Number(count)
    const safeCount =
      Number.isFinite(requested) && count != null
        ? Math.min(800, Math.max(10, Math.round(requested)))
        : defaultCount
    const key = this.getCacheKey(normalized, range, safeCount)
    const cached = this.chartCache.get(key)
    const now = Date.now()
    if (cached && cached.expiresAt > now) {
      return cached.data
    }

    const ktype = range === '10y' ? 'month' : range === '3mo' ? 'day' : 'week'
    const text = await fetchTencentText(
      `${TENCENT_KLINE_URL}?param=${encodeURIComponent(normalized)},${ktype},,,${safeCount},qfq`
    )
    const json = JSON.parse(text)
    const item = json?.data?.[normalized]
    // A股前复权在 qfqweek/qfqmonth 键下，其余直接 week/month
    const rows: string[][] = item?.[`qfq${ktype}`] || item?.[ktype] || []
    // 实时报价概要：qt 数组（下标见腾讯行情协议），板块信息接口未提供
    const qt: string[] = item?.qt?.[normalized] || []
    // 各市场开闭市状态：qt.market 形如 "时间|US_close_未开盘|USB_open_盘前交易|SH_close_已收盘|..."
    const marketKey = normalized.startsWith('us')
      ? 'US'
      : normalized.startsWith('hk')
        ? 'HK'
        : normalized.startsWith('sh')
          ? 'SH'
          : normalized.startsWith('sz')
            ? 'SZ'
            : ''
    let marketStatus: string | undefined
    if (marketKey && item?.qt?.market?.[0]) {
      const segments: string[] = item.qt.market[0].split('|')
      const candidates = segments.filter(seg => seg.split('_')[0]?.startsWith(marketKey))
      const trading = candidates.find(seg => seg.includes('open_交易中'))
      const exact = candidates.find(seg => seg.startsWith(`${marketKey}_`))
      marketStatus = trading
        ? '交易中'
        : exact
          ? exact.split('_').slice(2).join('_') || undefined
          : undefined
    }
    const num = (v: any) => {
      const n = Number(v)
      return Number.isFinite(n) && v !== '' && v != null ? n : null
    }
    const quote =
      qt.length > 45 && num(qt[3]) != null
        ? {
            price: num(qt[3])!,
            change: num(qt[31]) ?? 0,
            changePercent: num(qt[32]) ?? 0,
            high: num(qt[33]) ?? 0,
            low: num(qt[34]) ?? 0,
            pe: num(qt[39]),
            marketCap: num(qt[45]),
            marketStatus,
          }
        : undefined
    const result: MarketChartResult = {
      symbol: normalized,
      name: item?.qt?.[normalized]?.[1] || item?.name || normalized,
      range,
      interval: ktype,
      currency: normalized.startsWith('us') ? 'USD' : normalized.startsWith('hk') ? 'HKD' : 'CNY',
      timestamps: [],
      opens: [],
      closes: [],
      high: [],
      low: [],
      volume: [],
      quote,
    }
    for (const row of rows) {
      const [date, open, close, high, low, volume] = row
      result.timestamps.push(new Date(`${date}T00:00:00+08:00`).getTime())
      result.opens.push(Number(open))
      result.closes.push(Number(close))
      result.high.push(Number(high))
      result.low.push(Number(low))
      result.volume.push(Number(volume))
    }
    this.chartCache.set(key, { expiresAt: now + 5 * 60 * 1000, data: result })
    return result
  }

  /**
   * 批量实时报价：qt.gtimg.cn 支持逗号分隔多个代码，一次请求返回全部
   * 返回 null 的标的是查询失败或代码不存在
   */
  async fetchQuotes(symbols: string[]): Promise<Record<string, MarketQuote | null>> {
    // qt.gtimg 的美股代码不带交易所后缀（usAAPL，而非 usAAPL.OQ）
    const toQtSymbol = (s: string) => (s.startsWith('us') && s.includes('.') ? s.split('.')[0] : s)
    const normalized = symbols
      .map(s => toQtSymbol(s.trim()))
      .filter(Boolean)
      .slice(0, 50)
    const result: Record<string, MarketQuote | null> = {}
    if (!normalized.length) return result
    const response = await fetch(
      `https://qt.gtimg.cn/q=${normalized.join(',')}`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } as any }
    )
    if (!response.ok) {
      throw new BadRequestException(`腾讯行情请求失败：${response.status}`)
    }
    // qt.gtimg.cn 返回 GBK 编码的 v_xxx="...~..." 文本
    const buffer = await response.arrayBuffer()
    const text = new TextDecoder('gbk').decode(buffer)
    const num = (v: any) => {
      const n = Number(v)
      return Number.isFinite(n) && v !== '' && v != null ? n : null
    }
    const re = /v_([^=]+)="([^"]*)"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text))) {
      const fields = m[2].split('~')
      if (fields.length <= 45 || num(fields[3]) == null) {
        result[m[1]] = null
        continue
      }
      result[m[1]] = {
        price: num(fields[3])!,
        change: num(fields[31]) ?? 0,
        changePercent: num(fields[32]) ?? 0,
        high: num(fields[33]) ?? 0,
        low: num(fields[34]) ?? 0,
        pe: num(fields[39]),
        marketCap: num(fields[45]),
      }
    }
    return result
  }
}

// Comment
export interface StockCommentDocument extends Document {
  user: string
  symbol: string
  content: string
  tags: string[]
  targetPrice?: number | null
  currentPrice?: number | null
  created_time: Date
}

export const StockCommentSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    symbol: String,
    content: String,
    tags: [String],
    targetPrice: { type: Number, default: null },
    // 评论创建时的当前价格，用于计算完成百分比（编辑评论时不更新）
    currentPrice: { type: Number, default: null },
    created_time: { type: Date, default: Date.now },
  },
  { timestamps: false },
)

@Injectable()
export class StockCommentService {
  constructor(
    @InjectModel('StockComment')
    private readonly commentModel: Model<StockCommentDocument>,
  ) {}

  /** 同一标的一天只保留一条评论；目标价为空则移除当天评论，否则覆盖当天评论 */
  async addComment(
    symbol: string,
    content: string,
    tags: string[] = [],
    date?: string,
    targetPrice?: number | null,
    currentPrice?: number | null,
  ) {
    const normalized = symbol.trim()
    const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '')
    const now = new Date()
    const pad2 = (n: number) => String(n).padStart(2, '0')
    const targetDate = validDate
      ? (date as string)
      : `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
    const dayStart = new Date(`${targetDate}T00:00:00`)
    const dayEnd = new Date(`${targetDate}T23:59:59.999`)

    const validTarget =
      typeof targetPrice === 'number' && Number.isFinite(targetPrice) && targetPrice > 0
        ? Math.round(targetPrice * 10000) / 10000
        : null

    if (validTarget == null) {
      await this.commentModel
        .deleteMany({
          symbol: normalized,
          created_time: { $gte: dayStart, $lte: dayEnd },
        })
        .exec()
      return { deleted: true, date: targetDate }
    }

    const validCurrent =
      typeof currentPrice === 'number' && Number.isFinite(currentPrice) && currentPrice > 0
        ? Math.round(currentPrice * 10000) / 10000
        : null
    const cleanTags = tags
      .map(tag => tag.trim())
      .filter(Boolean)
      .slice(0, 5)

    return this.commentModel
      .findOneAndUpdate(
        {
          symbol: normalized,
          created_time: { $gte: dayStart, $lte: dayEnd },
        },
        {
          $set: {
            symbol: normalized,
            content,
            tags: cleanTags,
            targetPrice: validTarget,
            currentPrice: validCurrent,
            created_time: dayStart,
          },
        },
        { upsert: true, new: true },
      )
      .exec()
  }

  async getComments(symbol: string): Promise<StockComment[]> {
    const normalized = symbol.trim()
    return this.commentModel
      .find({ symbol: normalized })
      .sort({ created_time: -1 })
      .exec()
  }

  /** 编辑只改内容、标签和期望价格，不动 created_time（显示时间不变） */
  async updateComment(
    id: string,
    content: string,
    tags: string[] = [],
    targetPrice?: number | null,
  ) {
    const validTarget =
      typeof targetPrice === 'number' && Number.isFinite(targetPrice) && targetPrice > 0
        ? Math.round(targetPrice * 10000) / 10000
        : null
    return this.commentModel
      .findByIdAndUpdate(
        id,
        {
          $set: {
            content,
            tags: tags.map(tag => tag.trim()).filter(Boolean).slice(0, 5),
            targetPrice: validTarget,
          },
        },
        { new: true },
      )
      .exec()
  }

  async deleteComment(id: string) {
    const deleted = await this.commentModel.findByIdAndDelete(id).exec()
    return { success: true, deletedCount: deleted ? 1 : 0 }
  }
}

// 全站一份的标的目录。图表高度等偏好仍留在用户设置里。
const StockWatchItemSchema = new Schema(
  {
    symbol: String,
    name: String,
    type: String,
    exchange: String,
    currency: String,
    addedAt: Number,
    group: String,
  },
  { _id: false },
)

const StockCatalogSchema = new Schema({
  key: { type: String, required: true, unique: true },
  watchlist: { type: [StockWatchItemSchema], default: [] },
  groups: { type: [String], default: [] },
  defaultGroup: { type: String, default: '' },
})

const CATALOG_KEY = 'default'
const MAX_WATCHLIST = 200
const MAX_GROUPS = 50

const cleanWatchlist = (
  items: Array<Partial<MarketItem> | null | undefined> | undefined | null,
): MarketItem[] => {
  if (!Array.isArray(items)) return []
  return items
    .filter((item): item is Partial<MarketItem> => !!item && typeof item.symbol === 'string' && typeof item.name === 'string')
    .map(item => ({
      symbol: `${item.symbol || ''}`.trim(),
      name: `${item.name || ''}`.trim(),
      type: typeof item.type === 'string' ? item.type : '',
      exchange: typeof item.exchange === 'string' ? item.exchange : undefined,
      currency: typeof item.currency === 'string' ? item.currency : undefined,
      addedAt: Number.isFinite(Number(item.addedAt)) ? Number(item.addedAt) : undefined,
      group: typeof item.group === 'string' && item.group.trim() ? item.group.trim() : undefined,
    }))
    .filter(item => item.symbol && item.name)
    .slice(0, MAX_WATCHLIST)
}

const cleanGroups = (groups: string[] | undefined | null): string[] => {
  if (!Array.isArray(groups)) return []
  return Array.from(
    new Set(groups.filter(group => typeof group === 'string').map(group => group.trim()).filter(Boolean)),
  ).slice(0, MAX_GROUPS)
}

const toCatalog = (doc: {
  watchlist?: MarketItem[]
  groups?: string[]
  defaultGroup?: string
} | null): StockCatalog => ({
  watchlist: doc?.watchlist || [],
  groups: Array.isArray(doc?.groups) ? doc.groups : [],
  defaultGroup: typeof doc?.defaultGroup === 'string' ? doc.defaultGroup : '',
})

@Injectable()
export class StockCatalogService {
  constructor(
    @InjectModel('StockCatalog')
    private readonly catalogModel: Model<StockCatalog & Document>,
    private readonly userService: UserService,
  ) {}

  async getCatalog(): Promise<StockCatalog> {
    const existing = await this.catalogModel.findOne({ key: CATALOG_KEY }).lean()
    if (existing) return toCatalog(existing)
    const seed = await this.userService.findStockCatalogSeed()
    const created = await this.catalogModel
      .findOneAndUpdate(
        { key: CATALOG_KEY },
        {
          $setOnInsert: {
            key: CATALOG_KEY,
            watchlist: cleanWatchlist(seed?.watchlist),
            groups: cleanGroups(seed?.groups),
            defaultGroup: typeof seed?.defaultGroup === 'string' ? seed.defaultGroup.trim().slice(0, 30) : '',
          },
        },
        { upsert: true, new: true },
      )
      .lean()
    return toCatalog(created)
  }

  async updateCatalog(patch: Partial<StockCatalog>): Promise<StockCatalog> {
    await this.getCatalog()
    const $set: Partial<StockCatalog> = {}
    if (Array.isArray(patch.watchlist)) $set.watchlist = cleanWatchlist(patch.watchlist)
    if (Array.isArray(patch.groups)) $set.groups = cleanGroups(patch.groups)
    if (typeof patch.defaultGroup === 'string') {
      $set.defaultGroup = patch.defaultGroup.trim().slice(0, 30)
    }
    if (!Object.keys($set).length) return this.getCatalog()
    const updated = await this.catalogModel
      .findOneAndUpdate({ key: CATALOG_KEY }, { $set }, { new: true })
      .lean()
    return toCatalog(updated)
  }
}

// Controller
export class AddStockCommentDTO {
  symbol: string
  content: string
  tags?: string[]
  /** K 线选中日期 YYYY-MM-DD，作为评论时间 */
  date?: string
  /** 期望价格（画 K 线横虚线），无则空 */
  targetPrice?: number | null
  /** 评论时的当前价格（客户端随实时报价带上），无则空 */
  currentPrice?: number | null
}

@Controller('api/market')
export class MarketController {
  constructor(
    private readonly marketService: MarketService,
    private readonly commentService: StockCommentService,
    private readonly catalogService: StockCatalogService,
  ) {}

  @Public()
  @Get('catalog')
  async catalog() {
    return this.catalogService.getCatalog()
  }

  @Roles(3)
  @Put('catalog')
  async updateCatalog(@Body() body: Partial<StockCatalog>) {
    return this.catalogService.updateCatalog(body || {})
  }

  @Public()
  @Get('search')
  async search(@Query('q') query: string) {
    return this.marketService.searchSymbols(query || '')
  }

  @Public()
  @Get('chart')
  async chart(
    @Query('symbol') symbol: string,
    @Query('range') range: string,
    @Query('count') count: string,
  ) {
    const parsed = Number(count)
    return this.marketService.fetchChart(
      symbol,
      range || '1y',
      count != null && count !== '' && Number.isFinite(parsed) ? parsed : undefined,
    )
  }

  @Public()
  @Get('quotes')
  async quotes(@Query('symbols') symbols: string) {
    return this.marketService.fetchQuotes((symbols || '').split(','))
  }

  @Public()
  @Get('comments')
  async getComments(@Query('symbol') symbol: string) {
    return this.commentService.getComments(symbol || '')
  }

  @Post('comments')
  async addComment(@Body() body: AddStockCommentDTO) {
    const content = (body.content || '').trim()
    return this.commentService.addComment(
      body.symbol,
      content,
      body.tags || [],
      body.date,
      body.targetPrice,
      body.currentPrice,
    )
  }

  @Patch('comments/:id')
  async updateComment(
    @Param('id') id: string,
    @Body() body: { content?: string; tags?: string[]; targetPrice?: number | null },
  ) {
    const content = (body.content || '').trim()
    return this.commentService.updateComment(id, content, body.tags || [], body.targetPrice)
  }

  @Delete('comments/:id')
  async deleteComment(@Param('id') id: string) {
    return this.commentService.deleteComment(id)
  }
}

@Module({
  imports: [
    UsersModule,
    MongooseModule.forFeature([
      { name: 'StockComment', schema: StockCommentSchema },
      { name: 'StockCatalog', schema: StockCatalogSchema },
    ]),
  ],
  controllers: [MarketController],
  providers: [MarketService, StockCommentService, StockCatalogService],
})
export class MarketModule {}
