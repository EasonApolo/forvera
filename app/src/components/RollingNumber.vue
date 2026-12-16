<script setup lang="ts">
import { ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    value: number
    suffix?: string
  }>(),
  {
    suffix: '',
  },
)

const direction = ref<'up' | 'down'>('up')

watch(
  () => props.value,
  (next, prev) => {
    direction.value = next >= prev ? 'up' : 'down'
  },
)
</script>

<template>
  <span class="rolling-number">
    <span class="rolling-track">
      <Transition :name="direction === 'up' ? 'roll-up' : 'roll-down'">
        <span :key="value" class="rolling-value">{{ value }}</span>
      </Transition>
    </span>
    <span v-if="suffix" class="rolling-suffix">{{ suffix }}</span>
  </span>
</template>

<style lang="less" scoped>
.rolling-number {
  display: inline-flex;
  align-items: baseline;
  font-variant-numeric: tabular-nums;
}

.rolling-track {
  position: relative;
  display: inline-flex;
  overflow: hidden;
  height: 1.3em;
  line-height: 1.3em;
  vertical-align: bottom;
}

.rolling-value {
  display: inline-block;
}

.roll-up-enter-active,
.roll-up-leave-active,
.roll-down-enter-active,
.roll-down-leave-active {
  transition: transform 0.28s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.28s ease;
}

.roll-up-leave-active,
.roll-down-leave-active {
  position: absolute;
  left: 0;
  top: 0;
}

.roll-up-enter-from {
  transform: translateY(100%);
  opacity: 0;
}

.roll-up-leave-to {
  transform: translateY(-100%);
  opacity: 0;
}

.roll-down-enter-from {
  transform: translateY(-100%);
  opacity: 0;
}

.roll-down-leave-to {
  transform: translateY(100%);
  opacity: 0;
}
</style>
