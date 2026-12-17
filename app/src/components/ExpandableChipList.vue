<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    items: string[]
    maxRows?: number
    expandText?: string
    collapseText?: string
    badgeSet?: Set<string>
  }>(),
  {
    maxRows: 3,
    expandText: '展开',
    collapseText: '收起',
  },
)

const emit = defineEmits<{
  (e: 'select', item: string): void
}>()

let measureCtx: CanvasRenderingContext2D | null = null
const getMeasureCtx = () => {
  if (!measureCtx && typeof document !== 'undefined') {
    const canvas = document.createElement('canvas')
    measureCtx = canvas.getContext('2d')
  }
  return measureCtx
}

const gridRef = ref<HTMLElement | null>(null)
const containerWidth = ref(0)
const fontSpec = ref('13px sans-serif')
const chipPadX = ref(16)
const gapX = ref(7.2)
const trimCount = ref(0)
const expanded = ref(false)

let resizeObserver: ResizeObserver | null = null

const syncMetrics = () => {
  const el = gridRef.value
  if (!el) return
  containerWidth.value = el.clientWidth
  const style = window.getComputedStyle(el)
  const rootSize = parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16
  fontSpec.value = `13px ${style.fontFamily || 'sans-serif'}`
  chipPadX.value = rootSize * 1.0 // padding: 0.2rem 0.5rem -> 左右共 1rem
  gapX.value = parseFloat(style.columnGap) || rootSize * 0.45
}

const estimatedCount = computed(() => {
  const total = props.items.length
  if (!total) return 0
  const maxW = containerWidth.value
  if (maxW <= 0) return Math.min(total, props.maxRows * 8)

  const ctx = getMeasureCtx()
  if (ctx) ctx.font = fontSpec.value

  let row = 1
  let rowWidth = 0
  let count = 0

  for (let i = 0; i < total; i++) {
    const label = props.items[i]
    const textW = ctx ? ctx.measureText(label).width : label.length * 7.8
    const chipW = Math.ceil(textW) + chipPadX.value + 1
    const nextW = rowWidth === 0 ? chipW : rowWidth + gapX.value + chipW
    if (nextW > maxW && rowWidth > 0) {
      row += 1
      if (row > props.maxRows) break
      rowWidth = chipW
    } else {
      rowWidth = nextW
    }
    count += 1
  }

  return Math.max(1, count)
})

const visibleCount = computed(() =>
  Math.max(1, Math.min(props.items.length, estimatedCount.value - trimCount.value)),
)

const hasOverflow = computed(() => props.items.length > visibleCount.value)
const hiddenCount = computed(() => Math.max(0, props.items.length - visibleCount.value))

const renderedItems = computed(() =>
  expanded.value ? props.items : props.items.slice(0, visibleCount.value),
)

// 单次校验实际渲染行高，防止个别字体宽度偏差导致多出一行
const verifyRenderedRows = async () => {
  if (expanded.value || !gridRef.value) return
  await nextTick()
  const el = gridRef.value
  if (!el || expanded.value) return
  const children = Array.from(el.children) as HTMLElement[]
  if (!children.length) return

  const rowTops: number[] = []
  let overflowCount = 0
  for (const child of children) {
    const top = child.offsetTop
    if (!rowTops.some((t) => Math.abs(t - top) <= 4)) {
      rowTops.push(top)
    }
    if (rowTops.length > props.maxRows) {
      overflowCount += 1
    }
  }
  if (overflowCount > 0) {
    trimCount.value += overflowCount
  }
}

watch(
  [() => props.items, () => props.maxRows, containerWidth],
  () => {
    trimCount.value = 0
    void verifyRenderedRows()
  },
  { flush: 'post' },
)

watch(
  () => props.items,
  (next) => {
    if (expanded.value && next.length <= visibleCount.value) {
      expanded.value = false
    }
  },
)

onMounted(() => {
  syncMetrics()
  void verifyRenderedRows()
  if (typeof ResizeObserver !== 'undefined' && gridRef.value) {
    resizeObserver = new ResizeObserver(() => {
      syncMetrics()
    })
    resizeObserver.observe(gridRef.value)
  }
})

onUnmounted(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})
</script>

<template>
  <div class="expandable-chip-list">
    <div ref="gridRef" class="chip-grid">
      <div
        v-for="item in renderedItems"
        :key="item"
        class="word-chip"
        @click="emit('select', item)"
      >
        {{ item }}
        <span
          v-if="badgeSet?.has(item)"
          class="chip-badge"
          title="后台定时任务自动查词完成"
        ></span>
      </div>
    </div>
    <div v-if="hasOverflow" class="toggle-row">
      <button type="button" class="toggle-btn" @click="expanded = !expanded">
        <template v-if="!expanded">{{ expandText }}（+{{ hiddenCount }}）▾</template>
        <template v-else>{{ collapseText }} ▴</template>
      </button>
    </div>
  </div>
</template>

<style lang="less" scoped>
.expandable-chip-list {
  width: 100%;
}

.chip-grid {
  display: flex;
  flex-wrap: wrap;
  align-content: flex-start;
  gap: 0.35rem 0.45rem;
  padding-top: 3px;
}

.word-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.2rem 0.5rem;
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: 13px;
  line-height: 18px;
  cursor: pointer;
  transition: 0.15s ease;

  &:hover {
    color: var(--primary-color);
  }

  .chip-badge {
    position: absolute;
    top: -2px;
    right: -2px;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--primary-color);
    box-shadow: 0 0 0 1.5px var(--card-bg);
    pointer-events: none;
  }
}

.toggle-row {
  margin-top: 0.25rem;
  display: flex;
  align-items: center;
}

.toggle-btn {
  appearance: none;
  border: none;
  background: transparent;
  padding: 0.1rem 0.2rem;
  font-size: 11px;
  line-height: 16px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
  transition: color 0.15s ease;

  &:hover {
    color: var(--primary-color);
  }
}
</style>
