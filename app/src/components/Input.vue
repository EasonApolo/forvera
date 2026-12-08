<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import CircleBtn from './CircleBtn.vue';

const inputRef = ref<HTMLInputElement | null>(null)

const props = withDefaults(
  defineProps<{
    modelValue?: string | number
    placeholder?: string
    small?: boolean
    password?: boolean
    type?: string
    allowClear?: boolean
    autofocus?: boolean
  }>(),
  {
    modelValue: '',
    placeholder: '',
    small: false,
    password: false,
    type: 'text',
    allowClear: true,
    autofocus: false,
  }
)

onMounted(() => {
  if (props.autofocus) {
    nextTick(() => {
      inputRef.value?.focus()
    })
  }
})

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
  (e: 'clear'): void
  /** 回车（已在组件内过滤输入法选词时的 composing 回车） */
  (e: 'enter'): void
}>()

const inputType = computed(() => (props.password ? 'password' : props.type))

const onInput = (event: Event) => {
  emit('update:modelValue', (event.target as HTMLInputElement).value)
}

const onKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Enter') return
  // 输入法候选选词时的回车（isComposing / keyCode 229）不触发 enter
  if (event.isComposing || (event as any).keyCode === 229) return
  emit('enter')
}

const onClickClear = () => {
  emit('update:modelValue', '')
  emit('clear')
  if (document.activeElement !== inputRef.value) {
    inputRef.value?.focus({ preventScroll: true })
  }
}
</script>

<template>
  <div class="input-wrapper">
    <input
      ref="inputRef"
      v-bind="$attrs"
      class="input"
      :class="{ small: small, 'has-clear': allowClear && modelValue }"
      :type="inputType"
      :value="modelValue"
      :placeholder="placeholder"
      @input="onInput"
      @keydown="onKeydown"
    />
    <div
      v-if="allowClear && modelValue"
      class="clear-hit"
      aria-label="清除"
      @mousedown.prevent
      @click="onClickClear"
    >
      <CircleBtn
        class="search-clear-btn"
        icon="close"
        :size="small ? 16 : 20"
        :font-size="11"
      />
    </div>
  </div>
</template>

<style scoped lang="less">
.input-wrapper {
  position: relative;

  .clear-hit {
    position: absolute;
    right: 0;
    top: 0;
    bottom: 0;
    width: 32px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    z-index: 100;
  }

  .search-clear-btn {
    pointer-events: none;
  }
}
.input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 0.65rem 0.85rem;
  border: 1px solid var(--border-light);
  border-radius: 0.75rem;
  font-size: 14px;
  line-height: 1.2;
  background: var(--bg);
  color: var(--text);
  transition: border-color 0.125s ease, background-color 0.125s ease;

  &:hover {
    border-color: var(--primary-color);
  }

  &:focus {
    outline: none;
    border-color: var(--primary-color);
    background: var(--card-bg);
  }

  &:autofill,
  &:-webkit-autofill,
  &:-webkit-autofill:hover,
  &:-webkit-autofill:focus,
  &:-webkit-autofill:active {
    -webkit-text-fill-color: var(--text);
    box-shadow: 0 0 0 1000px var(--card-bg) inset;
    caret-color: var(--text);
    background-color: var(--card-bg) !important;
    transition: background-color 9999s ease-out 0s;
  }

  &[type='number'] {
    -moz-appearance: textfield;
    appearance: textfield;

    &::-webkit-outer-spin-button,
    &::-webkit-inner-spin-button {
      -webkit-appearance: none;
      margin: 0;
    }
  }

  &.has-clear {
    padding-right: 2rem;
  }

  &.small {
    padding: 0.45rem 0.6rem;
    border-radius: 0.6rem;
    font-size: 13px;

    &.has-clear {
      padding-right: 1.85rem;
    }
  }
}
</style>
