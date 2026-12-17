<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{
  values: number[]
}>()

const activePercent = ref<number | null>(null)

const buckets = computed(() => {
  const counts = new Array<number>(101).fill(0)
  for (const raw of props.values) {
    const p = Math.max(0, Math.min(100, Math.round(Number(raw) || 0)))
    counts[p] += 1
  }
  return counts
})

const maxCount = computed(() => Math.max(1, ...buckets.value))

const average = computed(() => {
  if (!props.values.length) return 0
  const sum = props.values.reduce((acc, v) => acc + Math.max(0, Math.min(100, Number(v) || 0)), 0)
  return Math.round(sum / props.values.length)
})

const barColor = (percent: number, isActive: boolean) => {
  if (isActive) return 'var(--text)'
  if (percent < 20) return 'rgba(214, 79, 79, 0.78)'
  if (percent < 40) return 'rgba(217, 155, 38, 0.78)'
  if (percent < 60) return 'rgba(66, 185, 131, 0.48)'
  if (percent < 80) return 'rgba(66, 185, 131, 0.75)'
  return 'var(--primary-color)'
}

const barHeight = (count: number) => {
  if (count <= 0) return 0
  // 至少 2px 可见高度，避免 1 个词在极大峰值下完全看不见
  return Math.max(2, (count / maxCount.value) * 52)
}

const updateActiveFromClientX = (event: MouseEvent | TouchEvent) => {
  const el = event.currentTarget as SVGSVGElement | null
  if (!el) return
  const rect = el.getBoundingClientRect()
  if (!rect.width) return
  const clientX =
    'touches' in event
      ? event.touches[0]?.clientX ?? event.changedTouches[0]?.clientX ?? 0
      : event.clientX
  const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
  activePercent.value = Math.min(100, Math.floor(ratio * 101))
}

const clearActive = () => {
  activePercent.value = null
}
</script>

<template>
  <div class="histogram-wrap">
    <div class="histogram-head">
      <span class="histogram-stat">
        <template v-if="activePercent !== null">
          <strong>{{ activePercent }}%</strong>：{{ buckets[activePercent] }} 词
        </template>
        <template v-else>
          均值 {{ average }}%
        </template>
      </span>
    </div>
    <svg
      class="histogram-svg"
      viewBox="0 0 202 56"
      preserveAspectRatio="none"
      @mousemove="updateActiveFromClientX"
      @mouseleave="clearActive"
      @touchstart.passive="updateActiveFromClientX"
      @touchmove.passive="updateActiveFromClientX"
      @touchend="clearActive"
    >
      <!-- 20% / 40% / 60% / 80% 区间辅助竖线 -->
      <line
        v-for="mark in [20, 40, 60, 80]"
        :key="mark"
        :x1="mark * 2"
        y1="0"
        :x2="mark * 2"
        y2="56"
        class="grid-line"
      />
      <!-- 底基线 -->
      <line x1="0" y1="55.5" x2="202" y2="55.5" class="base-line" />
      <!-- 0% ~ 100% 共 101 根 1% 柱子 -->
      <rect
        v-for="(count, percent) in buckets"
        :key="percent"
        :x="percent * 2 + 0.25"
        :y="55 - barHeight(count)"
        width="1.5"
        :height="barHeight(count)"
        rx="0.4"
        :fill="barColor(percent, activePercent === percent)"
      />
      <!-- 悬停指示竖线 -->
      <line
        v-if="activePercent !== null"
        :x1="activePercent * 2 + 1"
        y1="0"
        :x2="activePercent * 2 + 1"
        y2="56"
        class="active-line"
      />
    </svg>
    <div class="histogram-axis">
      <span>0%</span>
      <span>20%</span>
      <span>40%</span>
      <span>60%</span>
      <span>80%</span>
      <span>100%</span>
    </div>
  </div>
</template>

<style lang="less" scoped>
.histogram-wrap {
  margin-bottom: 0.65rem;
  padding: 0.45rem 0.6rem 0.4rem;
  border-radius: 8px;
  background: var(--bg);
  border: 1px solid var(--border-light);
  user-select: none;
}

.histogram-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  margin-bottom: 0.35rem;
  font-size: 11px;
  line-height: 15px;
  color: var(--text-secondary);
}

.histogram-stat {
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);

  strong {
    color: var(--text);
    font-weight: 600;
  }
}

.histogram-svg {
  display: block;
  width: 100%;
  height: 56px;
  cursor: crosshair;

  .grid-line {
    stroke: var(--border-light);
    stroke-width: 0.6;
    stroke-dasharray: 2 2;
  }

  .base-line {
    stroke: var(--border-light);
    stroke-width: 0.8;
  }

  .active-line {
    stroke: var(--text-muted);
    stroke-width: 0.6;
    opacity: 0.7;
  }
}

.histogram-axis {
  display: flex;
  justify-content: space-between;
  margin-top: 0.2rem;
  font-size: 10px;
  line-height: 12px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
</style>
