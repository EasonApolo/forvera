<script setup lang="ts">
import { computed } from 'vue'
import Btn from './Btn.vue'
import { useVisualViewport } from '../utils/useVisualViewport'

const { maskStyle: viewportMaskStyle } = useVisualViewport()

const props = withDefaults(
  defineProps<{
    show: boolean
    title?: string
    cancelText?: string
    confirmText?: string
    confirmLoading?: boolean
    closeOnMask?: boolean
    blurBackdrop?: boolean
    placement?: 'bottom' | 'center'
    maxWidth?: number
    paddingBottom?: boolean
    hideFooter?: boolean
  }>(),
  {
    title: '',
    cancelText: '取消',
    confirmText: '确认',
    confirmLoading: false,
    closeOnMask: true,
    blurBackdrop: true,
    placement: 'center',
    maxWidth: 734,
    paddingBottom: true,
    hideFooter: false,
  }
)

const emit = defineEmits<{
  (e: 'update:show', value: boolean): void
  (e: 'cancel'): void
  (e: 'confirm'): void
}>()

const maskClass = computed(() => ({
  'placement-bottom': props.placement === 'bottom',
  'placement-center': props.placement === 'center',
  'padding-bottom': props.paddingBottom && props.placement === 'bottom',
  'no-backdrop-blur': !props.blurBackdrop,
}))

const close = () => {
  emit('update:show', false)
}

const handleCancel = () => {
  emit('cancel')
  emit('update:show', false)
}

const handleConfirm = () => {
  emit('confirm')
}
</script>

<template>
  <Teleport to="body">
    <div v-if="show" class="modal-mask" :class="maskClass" :style="viewportMaskStyle" @click.self="closeOnMask && close()">
      <div class="modal-panel" :style="maxWidth ? { maxWidth: `${maxWidth}px` } : undefined">
        <div v-if="title" class="modal-title">{{ title }}</div>
        <div class="modal-content">
          <slot></slot>
        </div>
        <div v-if="!hideFooter" class="modal-actions">
          <Btn @click="handleCancel">{{ cancelText }}</Btn>
          <Btn type="primary" :loading="confirmLoading" @click="handleConfirm">{{
            confirmText
          }}</Btn>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style lang="less" scoped>
.modal-mask {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  justify-content: center;
  padding: 8px;
  box-sizing: border-box;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(2px);

  &.no-backdrop-blur {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }

  &.placement-bottom {
    align-items: flex-end;
  }

  &.placement-center {
    align-items: center;
  }

  &.placement-bottom.padding-bottom {
    padding-bottom: 84px;
  }
}

.modal-panel {
  width: min(calc(100% - 16px), 734px);
  box-sizing: border-box;
  max-height: calc(100% - 16px);
  overflow: auto;
  border-radius: 0.5rem;
  background: var(--card-bg);
  box-shadow: 0 16px 42px rgba(0, 0, 0, 0.18);
  padding: 0.625rem;
  -webkit-font-smoothing: antialiased;
  font-size: 13px;
  line-height: 1.45;
  /* Teleport 到 body 后脱离了 #app 的 color: var(--text)，需自带，否则暗黑模式下是黑色默认字 */
  color: var(--text);
}

.modal-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--text);
  margin-bottom: .75rem;
}

.modal-content {
  display: flex;
  flex-direction: column;
  gap: .5rem;

  /deep/ .item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    .label {
      font-weight: normal;
      color: var(--text-secondary);
    }
    .value {
      font-weight: normal;
      color: var(--text);
    }
  }
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 0.9rem;
  flex-wrap: wrap;
}

@media (max-width: 768px) {
  .modal-actions {
    justify-content: flex-end;
  }
}
</style>
