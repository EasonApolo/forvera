import { onMounted, onUnmounted, ref } from 'vue'

/**
 * 跟随移动端 visualViewport（软键盘弹出时自动收缩高度并贴合可视区域），
 * 避免 position: fixed; inset: 0 的弹窗被软键盘遮挡。
 */
export function useVisualViewport() {
  const maskStyle = ref<Record<string, string> | undefined>(undefined)
  const keyboardOpen = ref(false)

  const sync = () => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!vv) {
      maskStyle.value = undefined
      keyboardOpen.value = false
      return
    }
    const inset = window.innerHeight - vv.height
    keyboardOpen.value = inset > 80
    maskStyle.value = {
      top: `${vv.offsetTop}px`,
      height: `${vv.height}px`,
      bottom: 'auto',
    }
  }

  onMounted(() => {
    sync()
    const vv = window.visualViewport
    if (!vv) return
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
  })

  onUnmounted(() => {
    const vv = window.visualViewport
    if (!vv) return
    vv.removeEventListener('resize', sync)
    vv.removeEventListener('scroll', sync)
  })

  return { maskStyle, keyboardOpen }
}
