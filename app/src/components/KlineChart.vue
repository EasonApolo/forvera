<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { MarketChartResult } from 'shared/types/stock'

const props = defineProps<{
  chart: MarketChartResult | null
  loading?: boolean
  /** 评论标记：日期 + 期望价格（无期望价格则当日只画短竖线刻度）+ 评论时的价格 */
  commentMarks?: { date: string; targetPrice: number | null; currentPrice?: number | null }[]
  /** 当前 active（右侧展示的）评论日期，其当时价格用横虚线标出 */
  activeDate?: string
  /** 提示框相对指针的偏移，默认 20,20 */
  tooltipOffset?: { x?: number; y?: number }
  /** 纵轴最低点：low=时间段最低价，zero=0 点（默认） */
  yMin?: 'low' | 'zero'
}>()

// candlesticks
const CHART_W = 320
const CHART_H = 150

// 统一价格量程：最高点取 K 线 high 与当前 active 评论的目标价/当时价的最大值，
// 只有选中评论参与计算（老评论的离谱目标价不影响整图）；最低点按 yMin 设置取 0 或最低价。
// active 评论变化 → range 变化 → 蜡烛/虚线/刻度全部重算重绘
const priceRange = computed((): { min: number; max: number } | null => {
  const chart = props.chart
  const n = chart?.timestamps.length ?? 0
  if (!chart || !n) return null
  const values: number[] = []
  for (const v of chart.high) if (v != null && Number.isFinite(v) && v > 0) values.push(v)
  for (const v of chart.low) if (v != null && Number.isFinite(v) && v > 0) values.push(v)
  const active = (props.commentMarks ?? []).find(m => m.date === props.activeDate)
  if (active) {
    if (active.targetPrice != null && active.targetPrice > 0) values.push(active.targetPrice)
    if (active.currentPrice != null && active.currentPrice > 0) values.push(active.currentPrice)
  }
  if (!values.length) return null
  const max = Math.max(...values)
  const min = props.yMin === 'low' ? Math.min(...values) : 0
  if (!(max > min)) return null
  return { min, max }
})

const yOf = (range: { min: number; max: number }, v: number) =>
  CHART_H - ((v - range.min) / (range.max - range.min)) * CHART_H

const candles = computed(() => {
  const chart = props.chart
  const range = priceRange.value
  if (!chart || !range) return []
  const n = chart.timestamps.length
  if (!n) return []
  const slotW = CHART_W / n
  const bodyW = Math.max(1, slotW * 0.6)
  const y = (v: number) => yOf(range, v)
  const list: Array<{
    mid: number
    highY: number
    lowY: number
    bodyY: number
    bodyH: number
    bodyW: number
    up: boolean
  }> = []
  for (let i = 0; i < n; i++) {
    const open = chart.opens[i]
    const close = chart.closes[i]
    const high = chart.high[i]
    const low = chart.low[i]
    if (open == null || close == null || high == null || low == null) continue
    const mid = (i + 0.5) * slotW
    const up = close >= open
    list.push({
      mid,
      highY: y(high),
      lowY: y(low),
      bodyY: y(Math.max(open, close)),
      bodyH: Math.max(0.8, Math.abs(y(open) - y(close))),
      bodyW,
      up,
    })
  }
  return list
})

const upColor = '#ef5350'
const downColor = '#26a69a'

// 评论标记：所有评论节点画短竖线刻度；选中（active）评论若设了目标价，
// 其节点画 当时价→目标价 的纵虚线（样式与目标价横线一致）
const pad2 = (v: number) => String(v).padStart(2, '0')
const arrowGradId = (index: number) => `kline-arrow-grad-${chartUid}-${index}`
const chartUid = Math.random().toString(36).slice(2, 8)
const commentMarksLayer = computed(() => {
  const empty = {
    arrows: [] as Array<{ x: number; y1: number; y2: number; lineY2: number; headPoints: string; active: boolean }>,
    verticals: [] as Array<{ x: number; y1: number; y2: number }>,
    horizontals: [] as Array<{ y: number; kind: 'target' | 'current' | 'then' }>,
  }
  const chart = props.chart
  const range = priceRange.value
  if (!chart || !range) return empty
  const n = chart.timestamps.length
  if (!n) return empty
  const marks = props.commentMarks ?? []
  const slotW = CHART_W / n
  const y = (v: number) => yOf(range, v)
  // 坐标钳制在图内，目标价超出量程时线指向边缘
  const clampY = (v: number) => Math.max(0, Math.min(CHART_H, y(v)))
  const arrows: Array<{ x: number; y1: number; y2: number; lineY2: number; headPoints: string; active: boolean }> = []
  const verticals: Array<{ x: number; y1: number; y2: number }> = []
  // 横线三件套：最新价（灰色实线，常驻）+ active 评论的目标价（主题色虚线）/当时价（橙色虚线）
  const horizontals: Array<{ y: number; kind: 'target' | 'current' | 'then' }> = []
  const latest = chart.closes[n - 1]
  if (latest != null && Number.isFinite(latest)) {
    horizontals.push({ y: clampY(latest), kind: 'current' })
  }
  // 竖虚线才需要日期对应到某根K线的 x 坐标
  const interval =
    chart.interval || (chart.range === '10y' ? 'month' : chart.range === '3mo' ? 'day' : 'week')
  const candleDates: string[] = []
  for (let i = 0; i < n; i++) {
    const ts = chart.timestamps[i]
    if (ts == null) {
      candleDates.push('')
      continue
    }
    const d = new Date(ts)
    candleDates.push(`${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`)
  }
  const keyOf = (ds: string) => (interval === 'month' ? ds.slice(0, 7) : ds)
  for (const m of marks) {
    const idx = candleDates.findIndex(ds => ds && keyOf(ds) >= keyOf(m.date))
    if (idx < 0) continue
    const close = chart.closes[idx]
    if (close == null) continue
    const x = (idx + 0.5) * slotW
    if (m.targetPrice != null && m.targetPrice > 0) {
      // 在评论那天，用箭头从当时价格指向目标价格
      const startPrice =
        m.currentPrice != null && m.currentPrice > 0 ? m.currentPrice : close
      const y1 = clampY(startPrice)
      const y2 = clampY(m.targetPrice)
      const dir = y2 <= y1 ? -1 : 1
      const headLen = (6 / Math.max(1, svgBox.value.h)) * CHART_H
      const headHalfW = (2.8 / Math.max(1, svgBox.value.w)) * CHART_W
      const lineY2 = Math.abs(y2 - y1) >= headLen ? y2 - dir * (headLen - 0.5) : y2
      const headPoints = `${x},${y2} ${x - headHalfW},${y2 - dir * headLen} ${x + headHalfW},${y2 - dir * headLen}`
      arrows.push({ x, y1, y2, lineY2, headPoints, active: m.date === props.activeDate })
    } else {
      // 无目标价时只画短竖线刻度标记位置
      const yc = clampY(close)
      verticals.push({ x, y1: Math.max(0, yc - 6), y2: Math.min(CHART_H, yc + 6) })
    }
  }
  // active 评论的目标价/当时价横线（当时价不依赖目标价，有就画）
  const activeMark = marks.find(m => m.date === props.activeDate)
  if (activeMark) {
    if (activeMark.targetPrice != null && activeMark.targetPrice > 0) {
      horizontals.push({ y: clampY(activeMark.targetPrice), kind: 'target' })
    }
    if (activeMark.currentPrice != null && activeMark.currentPrice > 0) {
      horizontals.push({ y: clampY(activeMark.currentPrice), kind: 'then' })
    }
  }
  return { arrows, verticals, horizontals }
})

// 底部横轴刻度：
// 月K 每年(1月)1 tick、每2年1 label；周K 标在3/6/9/12月最后一天、label 为该月（12月、3月…）；
// 日K 每月第一根K线 tick+label（label 为月份 8月、9月…）
const xAxisMarks = computed(() => {
  const chart = props.chart
  const n = chart?.timestamps.length ?? 0
  if (!chart || !n) return []
  const interval =
    chart.interval ||
    (chart.range === '10y' ? 'month' : chart.range === '3mo' ? 'day' : 'week')
  const marks: Array<{ xPercent: number; label?: string }> = []
  if (interval === 'month') {
    for (let i = 0; i < n; i++) {
      const date = new Date(chart.timestamps[i])
      if (date.getMonth() !== 0) continue
      const year = date.getFullYear()
      marks.push({
        xPercent: ((i + 0.5) / n) * 100,
        label: year % 2 === 0 ? String(year) : undefined,
      })
    }
  } else if (interval === 'week') {
    // 3/6/9/12 月的最后一根周K，每 tick 带月份 label（12月、3月…）
    const QUARTER_END_MONTHS = [2, 5, 8, 11]
    for (let i = 0; i < n; i++) {
      const date = new Date(chart.timestamps[i])
      if (!QUARTER_END_MONTHS.includes(date.getMonth())) continue
      const isLastOfMonth =
        i === n - 1 || new Date(chart.timestamps[i + 1]).getMonth() !== date.getMonth()
      if (!isLastOfMonth) continue
      marks.push({
        xPercent: ((i + 0.5) / n) * 100,
        label: `${date.getMonth() + 1}月`,
      })
    }
  } else {
    // 每月第一根日K（1号非交易日则取其后的第一根），label 为月份（8月、9月…）
    let lastMonthKey = -1
    for (let i = 0; i < n; i++) {
      const date = new Date(chart.timestamps[i])
      const monthKey = date.getFullYear() * 12 + date.getMonth()
      if (monthKey === lastMonthKey) continue
      lastMonthKey = monthKey
      marks.push({
        xPercent: ((i + 0.5) / n) * 100,
        label: `${date.getMonth() + 1}月`,
      })
    }
  }
  return marks
})

// 纵轴刻度：目标（active 评论的目标价，未设则无此 tick）、最高、最低，tick 恒绘制；
// label 按 目标>最高>最低 优先级，与任一已显示 label 的值差距 <10%（以已显示值为基准）
// 则该 label 省略（tick 保留）。当前价由常驻横虚线标示，不再画 tick
const yAxisMarks = computed(() => {
  const chart = props.chart
  const range = priceRange.value
  const n = chart?.timestamps.length ?? 0
  if (!chart || !n || !range) return []
  const active = (props.commentMarks ?? []).find(m => m.date === props.activeDate)
  const target = active?.targetPrice != null && active.targetPrice > 0 ? active.targetPrice : null
  // 最高/最低 tick 只取 K 线本身的值，不参与目标价（目标价只影响量程缩放）
  const highs = chart.high.filter(v => v != null && v > 0)
  const high = highs.length ? Math.max(...highs) : null
  const lows = chart.low.filter(v => v != null && v > 0)
  const low = lows.length ? Math.min(...lows) : null
  const candidates: Array<{ value: number | null | undefined; tag: string }> = [
    { value: target, tag: 'target' },
    { value: high, tag: 'high' },
    { value: low, tag: 'low' },
  ]
  const marks: Array<{ topPercent: number; label?: string; tag: string }> = []
  const labeled: number[] = []
  for (const { value, tag } of candidates) {
    if (value == null || !Number.isFinite(value)) continue
    const topPercent = (1 - (value - range.min) / (range.max - range.min)) * 100
    // 与任一已显示 label 的值差距 <10% → label 省略，tick 线照画
    if (labeled.some(v => Math.abs(value - v) / v < 0.1)) {
      marks.push({ topPercent, tag })
      continue
    }
    labeled.push(value)
    const key = Math.round(value * 100) / 100
    marks.push({ topPercent, label: key.toFixed(2), tag })
  }
  return marks
})

// 点击/滑动选中蜡烛（触摸保留纵向滚动）
const svgRef = ref<SVGSVGElement | null>(null)
const svgBox = ref({ w: 320, h: 80 })
let svgObserver: ResizeObserver | null = null

const updateSvgBox = () => {
  const el = svgRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  if (rect.width > 0 && rect.height > 0) {
    svgBox.value = { w: rect.width, h: rect.height }
  }
}

onMounted(() => {
  updateSvgBox()
  if (typeof ResizeObserver !== 'undefined' && svgRef.value) {
    svgObserver = new ResizeObserver(updateSvgBox)
    svgObserver.observe(svgRef.value)
  }
})

onUnmounted(() => {
  svgObserver?.disconnect()
  svgObserver = null
})
const dragging = ref(false)
// 竖线常驻：选中的蜡烛下标，数据到达/切换后默认最右边一根，抬起不清除
const selectedIndex = ref<number | null>(null)
// 提示框跟随指针，默认位于指针右下方 (x, y) 偏移处；仅拖拽时展示。
// 翻转按视口判定（不是图表宽度）：展开态图表只占卡片一半宽，按图宽判定会常态翻到左边
const pointerPos = ref<{ x: number; y: number; clientX: number } | null>(null)
const tooltipEl = ref<HTMLElement | null>(null)

const emit = defineEmits<{
  (e: 'update:selectedDate', date: string): void
}>()

// 数据到达或切换 K 线范围后，竖线默认选中最右边一根
watch(
  () => props.chart,
  () => {
    const n = props.chart?.timestamps.length ?? 0
    selectedIndex.value = n > 0 ? n - 1 : null
  },
  { immediate: true },
)

const selectAt = (clientX: number, clientY: number) => {
  const chart = props.chart
  const svg = svgRef.value
  if (!chart || !svg) return
  const n = chart.timestamps.length
  if (!n) return
  const rect = svg.getBoundingClientRect()
  if (!rect.width) return
  pointerPos.value = { x: clientX - rect.left, y: clientY - rect.top, clientX }
  const x = ((clientX - rect.left) / rect.width) * CHART_W
  const index = Math.max(0, Math.min(n - 1, Math.floor((x / CHART_W) * n)))
  selectedIndex.value = index
}

// 松开后只隐藏提示框，竖线保留在选中位置
const clearSelection = () => {
  dragging.value = false
  pointerPos.value = null
}

const onPointerDown = (e: PointerEvent) => {
  dragging.value = true
  try {
    svgRef.value?.setPointerCapture?.(e.pointerId)
  } catch {
    // 部分浏览器不支持/拒绝捕获，忽略
  }
  selectAt(e.clientX, e.clientY)
  // 兜底：移动端指针事件序列不可靠（pointerup 可能不派发），
  // 在 window 挂一次性监听，手指抬起（或手势被取消）必定清理
  window.addEventListener('pointerup', clearSelection, { once: true })
  window.addEventListener('pointercancel', clearSelection, { once: true })
}
const onPointerMove = (e: PointerEvent) => {
  if (!dragging.value) return
  selectAt(e.clientX, e.clientY)
}
const onPointerUp = (e: PointerEvent) => {
  clearSelection()
  try {
    svgRef.value?.releasePointerCapture?.(e.pointerId)
  } catch {
    // 捕获可能已被浏览器隐式释放
  }
}

const selectedInfo = computed(() => {
  const chart = props.chart
  const n = chart?.timestamps.length ?? 0
  // 下标兜底钳制，避免数据变化后越界
  const index = selectedIndex.value == null ? n - 1 : Math.min(selectedIndex.value, n - 1)
  if (!chart || n === 0 || index < 0) return null
  const open = chart.opens[index]
  const close = chart.closes[index]
  const high = chart.high[index]
  const low = chart.low[index]
  const ts = chart.timestamps[index]
  if (open == null || close == null || high == null || low == null || ts == null) {
    return null
  }
  const d = new Date(ts)
  const prevClose = index > 0 ? chart.closes[index - 1] : null
  const change = prevClose != null ? close - prevClose : null
  const changePercent = prevClose ? (change! / prevClose) * 100 : null
  return {
    date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
    open,
    close,
    high,
    low,
    change,
    changePercent,
    xPercent: ((index + 0.5) / chart.timestamps.length) * 100,
    up: change == null ? close >= open : change >= 0,
  }
})

// 把竖线选中的日期同步给父组件（评论时间用）
watch(
  () => selectedInfo.value?.date,
  date => {
    if (date) emit('update:selectedDate', date)
  },
)

const tooltipStyle = computed(() => {
  if (!selectedInfo.value || !pointerPos.value) return undefined
  const offsetX = Math.abs(Number(props.tooltipOffset?.x)) || 20
  const offsetY = Number(props.tooltipOffset?.y) || 20
  const x = pointerPos.value.x
  const width = tooltipEl.value?.offsetWidth ?? 0
  // 右缘会顶到/超出屏幕右边缘时，整体翻到指针左侧，保持同样的间距
  const flip = pointerPos.value.clientX + offsetX + width > window.innerWidth
  return {
    left: `${x + (flip ? -offsetX : offsetX)}px`,
    top: `${pointerPos.value.y + offsetY}px`,
    transform: flip ? 'translateX(-100%)' : undefined,
  }
})
</script>

<template>
  <div class="kline-chart">
    <svg
      ref="svgRef"
      class="chart-svg"
      :viewBox="`0 0 ${CHART_W} ${CHART_H}`"
      preserveAspectRatio="none"
      @pointerdown.stop="onPointerDown"
      @pointermove.stop="onPointerMove"
      @pointerup.stop="onPointerUp"
      @pointercancel.stop="onPointerUp"
    >
      <g v-for="(c, i) in candles" :key="i">
        <line
          :x1="c.mid"
          :x2="c.mid"
          :y1="c.highY"
          :y2="c.lowY"
          :stroke="c.up ? upColor : downColor"
          stroke-width="1"
        />
        <rect
          :x="c.mid - c.bodyW / 2"
          :y="c.bodyY"
          :width="c.bodyW"
          :height="c.bodyH"
          :fill="c.up ? upColor : downColor"
        />
      </g>
      <line
        v-for="(h, i) in commentMarksLayer.horizontals"
        :key="`comment-h-${i}`"
        x1="0"
        :x2="CHART_W"
        :y1="h.y"
        :y2="h.y"
        :stroke="
          h.kind === 'current'
            ? 'var(--text-secondary)'
            : h.kind === 'then'
              ? '#fa8c16'
              : 'var(--primary-color)'
        "
        :stroke-width="h.kind === 'current' ? 0.8 : 0.6"
        :stroke-dasharray="h.kind === 'current' ? undefined : '3 3'"
        :opacity="h.kind === 'current' ? 0.55 : 0.5"
      />
      <defs>
        <linearGradient
          v-for="(a, i) in commentMarksLayer.arrows"
          :id="arrowGradId(i)"
          :key="`comment-arrow-grad-${i}`"
          gradientUnits="userSpaceOnUse"
          :x1="a.x"
          :y1="a.y1"
          :x2="a.x"
          :y2="a.y2"
        >
          <stop offset="0%" stop-color="#fa8c16" />
          <stop offset="100%" stop-color="var(--primary-color)" />
        </linearGradient>
      </defs>
      <g
        v-for="(a, i) in commentMarksLayer.arrows"
        :key="`comment-arrow-${i}`"
        :opacity="a.active ? 0.5 : 0.35"
      >
        <line
          :x1="a.x"
          :x2="a.x"
          :y1="a.y1"
          :y2="a.lineY2"
          :stroke="`url(#${arrowGradId(i)})`"
          stroke-width="1"
          vector-effect="non-scaling-stroke"
        />
        <polygon :points="a.headPoints" fill="var(--primary-color)" />
      </g>
      <line
        v-for="(v, i) in commentMarksLayer.verticals"
        :key="`comment-v-${i}`"
        :x1="v.x"
        :x2="v.x"
        :y1="v.y1"
        :y2="v.y2"
        stroke="var(--primary-color)"
        stroke-width="0.6"
        stroke-dasharray="3 3"
        opacity="0.5"
      />
      <line
        v-if="selectedInfo"
        :x1="selectedInfo.xPercent * (CHART_W / 100)"
        :x2="selectedInfo.xPercent * (CHART_W / 100)"
        y1="0"
        :y2="CHART_H"
        stroke="var(--text-secondary)"
        stroke-width="0.5"
        stroke-dasharray="2 2"
        opacity="0.6"
      />
    </svg>
    <div class="y-axis-layer">
      <div
        v-for="m in yAxisMarks"
        :key="`y-axis-${m.tag}`"
        class="y-axis-mark"
        :style="{ top: m.topPercent + '%' }"
      >
        <span class="y-axis-line"></span>
        <span v-if="m.label" class="y-axis-label">{{ m.label }}</span>
      </div>
    </div>
    <div class="axis-layer">
      <div
        v-for="(m, i) in xAxisMarks"
        :key="`axis-${i}`"
        class="axis-mark"
        :style="{ left: m.xPercent + '%' }"
      >
        <span class="axis-line"></span>
        <span v-if="m.label" class="axis-label">{{ m.label }}</span>
      </div>
    </div>
    <div v-if="selectedInfo && pointerPos" ref="tooltipEl" class="chart-tooltip" :style="tooltipStyle">
      <div class="tooltip-row">
        <span class="tooltip-date">{{ selectedInfo.date }}</span>
        <span
          class="tooltip-close"
          :style="{ color: selectedInfo.up ? upColor : downColor }"
          >{{ selectedInfo.close.toFixed(2) }}</span
        >
        <span
          v-if="selectedInfo.changePercent != null"
          :style="{ color: selectedInfo.up ? upColor : downColor }"
          >{{ selectedInfo.change >= 0 ? '+' : '' }}{{ selectedInfo.changePercent.toFixed(2) }}%</span
        >
      </div>
      <div class="tooltip-row tooltip-detail">
        <span>开 {{ selectedInfo.open.toFixed(2) }}</span>
        <span>高 {{ selectedInfo.high.toFixed(2) }}</span>
        <span>低 {{ selectedInfo.low.toFixed(2) }}</span>
      </div>
    </div>
    <div v-if="!candles.length" class="chart-empty">
      {{ loading ? '加载中…' : '暂无数据' }}
    </div>
  </div>
</template>

<style lang="less" scoped>
.kline-chart {
  position: relative;
  width: 100%;
  height: 100%;
  // 拖拽 K 线时禁止选中文字/触发浏览器手势
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;

  .chart-svg {
    width: 100%;
    height: 100%;
    display: block;
    // 横竖手势都留给 K 线（选中日期的拖拽），不在图上触发页面滚动
    touch-action: none;
    cursor: crosshair;
  }

  .y-axis-layer {
    position: absolute;
    // 必须铺满整个图高（与 SVG 同高）：百分比按 CHART_H 计算，
    // 底部留 12px 会让 tick 比 K 线/横线的实际位置整体偏高
    top: 0;
    bottom: 0;
    left: 0;
    pointer-events: none;
  }

  .y-axis-mark {
    position: absolute;
    left: 0;
    transform: translateY(-50%);

    .y-axis-line {
      display: block;
      width: 4px;
      height: 1px;
      background: var(--text-secondary);
      opacity: 0.5;
    }

    .y-axis-label {
      position: absolute;
      left: 5px;
      top: 50%;
      transform: translateY(-50%);
      font-size: 9px;
      line-height: 1;
      white-space: nowrap;
      color: var(--text-secondary);
      opacity: 0.8;
    }
  }

  .axis-layer {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 12px;
    pointer-events: none;
  }

  .axis-mark {
    position: absolute;
    bottom: 0;
    height: 100%;

    .axis-line {
      position: absolute;
      left: 0;
      bottom: 0;
      width: 1px;
      height: 4px;
      background: var(--text-secondary);
      opacity: 0.5;
    }

    .axis-label {
      position: absolute;
      left: 0;
      bottom: 3px;
      font-size: 9px;
      line-height: 1;
      white-space: nowrap;
      color: var(--text-secondary);
      opacity: 0.8;
      transform: translateX(-50%);
    }
  }

  .chart-tooltip {
    position: absolute;
    padding: 0.2rem 0.45rem;
    border-radius: 0.4rem;
    background: var(--card-bg);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
    font-size: 11px;
    line-height: 1.5;
    white-space: nowrap;
    pointer-events: none;
    z-index: 10;

    .tooltip-row {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.1rem;

      &.tooltip-detail {
        color: var(--text-secondary);
      }
    }

    .tooltip-date {
      color: var(--text-secondary);
    }

    .tooltip-close {
      font-weight: 600;
    }
  }

  .chart-empty {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 12px;
    color: var(--text-secondary);
  }
}
</style>
