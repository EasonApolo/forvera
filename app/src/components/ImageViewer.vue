<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useImageStore } from '../store/image'
import { PROGRESS_RING_CIRCUMFERENCE, PROGRESS_RING_RADIUS, progressDashOffset } from '../../../shared/imageCache'
import CircleBtn from './CircleBtn.vue'

const imageStore = useImageStore()

const scale = ref(1)
const translateX = ref(0)
const translateY = ref(0)
const rotation = ref(0)
const dragging = ref(false)
const startX = ref(0)
const startY = ref(0)
const pointerDownX = ref(0)
const pointerDownY = ref(0)
const dragMoved = ref(false)
const stageRef = ref<HTMLElement | null>(null)
const originalRef = ref<HTMLImageElement | null>(null)
const stageWidth = ref(0)
const stageHeight = ref(0)
const frameWidth = ref(0)
const frameHeight = ref(0)
const activePointers = new Map<number, { clientX: number; clientY: number }>()
const pinchStartDistance = ref(0)
const pinchStartScale = ref(1)
const pinchStartTranslateX = ref(0)
const pinchStartTranslateY = ref(0)
const pinchStartMidX = ref(0)
const pinchStartMidY = ref(0)

const frameDisplayWidth = computed(() => frameWidth.value || stageWidth.value)
const frameDisplayHeight = computed(() => frameHeight.value || stageHeight.value)
let restoreHtmlOverflow = ''
let restoreBodyOverflow = ''

const transformStyle = computed(() => {
  return `translate(${translateX.value}px, ${translateY.value}px) scale(${scale.value}) rotate(${rotation.value}deg)`
})

const updateLayout = () => {
  const originalEl = originalRef.value
  const stageEl = stageRef.value
  if (stageEl) {
    stageWidth.value = stageEl.clientWidth
    stageHeight.value = stageEl.clientHeight
  }

  const sourceWidth = originalEl?.naturalWidth || imageStore.width
  const sourceHeight = originalEl?.naturalHeight || imageStore.height

  if (!sourceWidth || !sourceHeight) {
    return
  }

  const fitScale = Math.min(
    (stageWidth.value * 0.96) / sourceWidth,
    (stageHeight.value * 0.92) / sourceHeight,
    1
  )
  frameWidth.value = Math.round(sourceWidth * fitScale)
  frameHeight.value = Math.round(sourceHeight * fitScale)
}

const resetTransform = () => {
  scale.value = 1
  translateX.value = 0
  translateY.value = 0
  rotation.value = 0
}

const resetInteractions = () => {
  dragging.value = false
  activePointers.clear()
  pinchStartDistance.value = 0
  pinchStartScale.value = 1
  pinchStartTranslateX.value = 0
  pinchStartTranslateY.value = 0
  pinchStartMidX.value = 0
  pinchStartMidY.value = 0
}

const zoomBy = (delta: number) => {
  const nextScale = Math.min(4, Math.max(1, scale.value + delta))
  scale.value = Number(nextScale.toFixed(2))
  if (scale.value === 1) {
    translateX.value = 0
    translateY.value = 0
  }
}

const rotateRight = () => {
  rotation.value += 90
}

const onDoubleClick = () => {
  if (scale.value > 1) {
    scale.value = 1
    translateX.value = 0
    translateY.value = 0
    return
  }
  scale.value = 2
  translateX.value = 0
  translateY.value = 0
}

const closeViewer = () => {
  resetTransform()
  frameWidth.value = 0
  frameHeight.value = 0
  imageStore.stopPreview()
}

const onBackdropClick = () => {
  if (dragMoved.value) {
    dragMoved.value = false
    return
  }
  closeViewer()
}

const onOriginalLoad = () => {
  if (imageStore.isFinal) {
    if (imageStore.originalUrl) {
      imageStore.markOriginalLoaded(imageStore.originalUrl)
    }
    imageStore.thumbUrl = ''
  }
  updateLayout()
}

const onWheel = (event: WheelEvent) => {
  event.preventDefault()
  zoomBy(event.deltaY > 0 ? -0.1 : 0.1)
}

const getStagePoint = (clientX: number, clientY: number) => {
  const rect = stageRef.value?.getBoundingClientRect()
  if (!rect) {
    return { x: clientX, y: clientY }
  }
  return {
    x: clientX - rect.left - rect.width / 2,
    y: clientY - rect.top - rect.height / 2,
  }
}

const beginPinch = () => {
  const rect = stageRef.value?.getBoundingClientRect()
  const points = Array.from(activePointers.values()).slice(0, 2)
  if (points.length < 2 || !rect) {
    return
  }

  pinchStartDistance.value = Math.hypot(points[0].clientX - points[1].clientX, points[0].clientY - points[1].clientY)
  pinchStartScale.value = scale.value
  pinchStartTranslateX.value = translateX.value
  pinchStartTranslateY.value = translateY.value
  pinchStartMidX.value = (points[0].clientX + points[1].clientX) / 2 - rect.left - rect.width / 2
  pinchStartMidY.value = (points[0].clientY + points[1].clientY) / 2 - rect.top - rect.height / 2
  dragging.value = true
}

const updatePinch = () => {
  const points = Array.from(activePointers.values()).slice(0, 2)
  if (points.length < 2 || pinchStartDistance.value <= 0) {
    return
  }

  const currentDistance = Math.hypot(points[0].clientX - points[1].clientX, points[0].clientY - points[1].clientY)
  const nextScale = Math.min(4, Math.max(1, pinchStartScale.value * (currentDistance / pinchStartDistance.value)))
  scale.value = Number(nextScale.toFixed(2))

  if (scale.value === 1) {
    translateX.value = 0
    translateY.value = 0
    return
  }

  const currentMidpoint = getStagePoint((points[0].clientX + points[1].clientX) / 2, (points[0].clientY + points[1].clientY) / 2)
  const scaleRatio = scale.value / pinchStartScale.value
  translateX.value = Number((currentMidpoint.x - (pinchStartMidX.value - pinchStartTranslateX.value) * scaleRatio).toFixed(2))
  translateY.value = Number((currentMidpoint.y - (pinchStartMidY.value - pinchStartTranslateY.value) * scaleRatio).toFixed(2))
}

const onPointerDown = (event: PointerEvent) => {
  activePointers.set(event.pointerId, {
    clientX: event.clientX,
    clientY: event.clientY,
  })
  const target = event.currentTarget as HTMLElement | null
  target?.setPointerCapture?.(event.pointerId)
  dragMoved.value = false
  pointerDownX.value = event.clientX
  pointerDownY.value = event.clientY

  if (activePointers.size >= 2) {
    beginPinch()
    return
  }

  if (scale.value <= 1) {
    dragging.value = false
    return
  }

  dragging.value = true
  startX.value = event.clientX - translateX.value
  startY.value = event.clientY - translateY.value
}

const onPointerMove = (event: PointerEvent) => {
  if (!activePointers.has(event.pointerId)) {
    return
  }

  activePointers.set(event.pointerId, {
    clientX: event.clientX,
    clientY: event.clientY,
  })

  if (activePointers.size >= 2) {
    updatePinch()
    return
  }

  if (!dragging.value || scale.value <= 1) {
    return
  }
  if (Math.hypot(event.clientX - pointerDownX.value, event.clientY - pointerDownY.value) > 4) {
    dragMoved.value = true
  }
  translateX.value = event.clientX - startX.value
  translateY.value = event.clientY - startY.value
}

const onPointerUp = (event: PointerEvent) => {
  activePointers.delete(event.pointerId)

  if (activePointers.size >= 2) {
    beginPinch()
    return
  }

  if (activePointers.size === 1 && scale.value > 1) {
    const point = Array.from(activePointers.values())[0]
    dragging.value = true
    startX.value = point.clientX - translateX.value
    startY.value = point.clientY - translateY.value
    return
  }

  dragging.value = false
}

onMounted(() => {
  window.addEventListener('resize', updateLayout)
})

onUnmounted(() => {
  window.removeEventListener('resize', updateLayout)
  document.documentElement.style.overflow = restoreHtmlOverflow
  document.body.style.overflow = restoreBodyOverflow
  resetInteractions()
})

watch(
  () => imageStore.show,
  async (show) => {
    if (!show) {
      document.documentElement.style.overflow = restoreHtmlOverflow
      document.body.style.overflow = restoreBodyOverflow
      resetInteractions()
      return
    }
    restoreHtmlOverflow = document.documentElement.style.overflow
    restoreBodyOverflow = document.body.style.overflow
    document.documentElement.style.overflow = 'hidden'
    document.body.style.overflow = 'hidden'
    await nextTick()
    updateLayout()
  }
)

watch(
  () => imageStore.url,
  async () => {
    frameWidth.value = 0
    frameHeight.value = 0
    await nextTick()
    updateLayout()
  }
)
</script>

<template>
  <transition name="fade">
    <div
      v-if="imageStore.show"
      class="image-viewer"
      @click="onBackdropClick"
      @wheel.prevent="onWheel"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
    >
      <div class="viewer-bg" @click.stop="onBackdropClick"></div>
      <div class="top-right" @click.stop>
        <div
          v-if="imageStore.downloading && imageStore.badgeMode === 'progress' && imageStore.speedText"
          class="viewer-speed"
          aria-live="polite"
        >
          {{ imageStore.speedText }}
        </div>
        <div
          v-if="imageStore.badgeMode"
          class="viewer-badge"
          :class="{
            'is-visible': imageStore.badgeVisible,
            'is-spin': imageStore.badgeMode === 'progress' && imageStore.progressPercent === null,
          }"
          aria-hidden="true"
        >
          <svg v-if="imageStore.badgeMode === 'cache'" viewBox="0 0 24 24">
            <path d="M13.5 2.5L5.5 13.5h5.5l-1 8 8-11h-5.5l1-8z" fill="currentColor" />
          </svg>
          <svg v-else viewBox="0 0 24 24">
            <circle :cx="12" :cy="12" :r="PROGRESS_RING_RADIUS" fill="none" stroke="currentColor" stroke-opacity="0.25" stroke-width="2.5" />
            <circle
              :cx="12"
              :cy="12"
              :r="PROGRESS_RING_RADIUS"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              :stroke-dasharray="PROGRESS_RING_CIRCUMFERENCE"
              :stroke-dashoffset="progressDashOffset(imageStore.progressPercent)"
              transform="rotate(-90 12 12)"
            />
          </svg>
        </div>
        <CircleBtn class="close-btn" variant="overlay" icon="close" aria-label="close" :size="36" :mobile-size="40" @click="closeViewer" />
      </div>
      <div class="toolbox" @click.stop>
        <CircleBtn variant="overlay" aria-label="rotate-right" :size="34" :mobile-size="36" @click="rotateRight">
          <img class="rotate-icon" src="/rotate.svg" alt="" aria-hidden="true" />
        </CircleBtn>
      </div>
      <div class="stage" ref="stageRef">
        <div
          class="media-frame"
          :style="{
            transform: transformStyle,
            width: `${frameDisplayWidth}px`,
            height: `${frameDisplayHeight}px`,
          }"
          @click.stop
          @pointerdown.stop.prevent="onPointerDown"
          @dblclick.stop="onDoubleClick"
        >
          <img
            v-if="imageStore.thumbUrl"
            class="thumb-layer"
            :src="imageStore.thumbUrl"
            :style="{
              width: `${frameDisplayWidth}px`,
              height: `${frameDisplayHeight}px`,
            }"
            draggable="false"
          />
          <img
            v-if="imageStore.url"
            class="original-layer"
            :src="imageStore.url"
            ref="originalRef"
            draggable="false"
            :style="{
              width: `${frameDisplayWidth}px`,
              height: `${frameDisplayHeight}px`,
              cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'default',
            }"
            @load="onOriginalLoad"
          />
        </div>
      </div>
    </div>
  </transition>
</template>

<style scoped lang="less">
.image-viewer {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  touch-action: none;
  overscroll-behavior: contain;
}

.viewer-bg {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.65);
}

.top-right {
  position: absolute;
  top: 1rem;
  right: 1rem;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.viewer-speed {
  height: 30px;
  padding: 0 10px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  background: var(--card-bg);
  color: var(--text-color);
  opacity: 0.78;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  user-select: none;
}

.viewer-badge {
  width: 34px;
  height: 34px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--card-bg);
  color: var(--text-color);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.28s ease;
}

.viewer-badge.is-visible {
  opacity: 0.78;
}

.viewer-badge svg {
  width: 60%;
  height: 60%;
  display: block;
}

.viewer-badge.is-spin svg {
  animation: viewer-spin 0.85s linear infinite;
}

@keyframes viewer-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 768px) {
  .viewer-speed {
  height: 30px;
  padding: 0 10px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  background: var(--card-bg);
  color: var(--text-color);
  opacity: 0.78;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  user-select: none;
}

.viewer-badge {
    width: 36px;
    height: 36px;
  }
}

.close-btn {
  position: relative;
}

.image-viewer :deep(.circle-btn) {
  box-shadow: none;
  opacity: 0.75;
}

.toolbox {
  position: absolute;
  left: 1rem;
  top: 1rem;
  z-index: 3;
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.rotate-icon {
  width: 60%;
  height: 60%;
  object-fit: contain;
  display: block;
}

@media (max-width: 768px) {
  .top-right {
    top: 0.75rem;
    right: 0.75rem;
  }

  .toolbox {
    left: 0.75rem;
    top: 0.75rem;
    gap: 0.25rem;
  }
}

.stage {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: visible;
  z-index: 2;
}

.media-frame {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  transform-origin: center center;
  transition: transform 0.08s ease-out;
}

.thumb-layer {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  object-fit: contain;
  object-position: center;
  border-radius: 8px;
  filter: none;
  opacity: 1;
  pointer-events: none;
}

.original-layer {
  position: relative;
  max-width: none;
  max-height: none;
  user-select: none;
  transform-origin: center center;
  transition: opacity 0.15s ease;
}

.fade-enter-active,
.fade-leave-active {
  transition: 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
