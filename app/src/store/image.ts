import { defineStore } from 'pinia'
import { parseImageSizeFromUrl, toViewerUrls } from '@/components/imageViewer'
import { BADGE_HOLD_MS, formatDownloadStats, loadOriginalImage } from '../../../shared/imageCache'

let activeAbortController: AbortController | null = null
let hideBadgeTimer: number | null = null

function clearBadgeTimer() {
  if (hideBadgeTimer !== null) {
    window.clearTimeout(hideBadgeTimer)
    hideBadgeTimer = null
  }
}

export const useImageStore = defineStore('image', {
  state: () => {
    return {
      url: '',
      originalUrl: '',
      thumbUrl: '',
      width: 0,
      height: 0,
      isFinal: false,
      downloading: false,
      speedText: '',
      badgeMode: null as 'progress' | 'cache' | null,
      badgeVisible: false,
      progressPercent: 0 as number | null,
      loadedOriginals: {} as Record<string, boolean>,
    }
  },
  getters: {
    show: state => !!state.url || !!state.thumbUrl || !!state.originalUrl
  },
  actions: {
    markOriginalLoaded(url: string) {
      if (!url) return
      this.loadedOriginals[url] = true
    },
    preview(url: string) {
      clearBadgeTimer()
      activeAbortController?.abort()
      const controller = new AbortController()
      activeAbortController = controller

      const { original, thumb } = toViewerUrls(url)
      const size = parseImageSizeFromUrl(original)
      const alreadyLoaded = !!this.loadedOriginals[original]
      this.originalUrl = original
      this.url = ''
      this.thumbUrl = alreadyLoaded ? '' : thumb
      this.width = size?.width || 0
      this.height = size?.height || 0
      this.isFinal = false
      this.downloading = !alreadyLoaded
      this.speedText = ''
      this.badgeMode = alreadyLoaded ? 'cache' : 'progress'
      this.badgeVisible = true
      this.progressPercent = alreadyLoaded ? 100 : 0

      void loadOriginalImage(original, {
        signal: controller.signal,
        onProgress: next => {
          if (controller.signal.aborted || this.originalUrl !== original) return
          this.progressPercent = next.percent
          this.speedText = formatDownloadStats(next)
        },
        onPartialUrl: partialUrl => {
          if (controller.signal.aborted || this.originalUrl !== original || this.isFinal) return
          this.url = partialUrl
        },
      })
        .then(({ url: resolvedUrl, fromCache }) => {
          if (controller.signal.aborted || this.originalUrl !== original) return
          this.loadedOriginals[original] = true
          this.isFinal = true
          this.downloading = false
          this.speedText = ''
          this.url = resolvedUrl
          this.badgeMode = fromCache ? 'cache' : 'progress'
          this.progressPercent = 100
          this.badgeVisible = true
          clearBadgeTimer()
          hideBadgeTimer = window.setTimeout(() => {
            if (this.originalUrl === original) {
              this.badgeVisible = false
            }
            hideBadgeTimer = null
          }, BADGE_HOLD_MS)
        })
        .catch(err => {
          if (controller.signal.aborted || err?.name === 'AbortError' || this.originalUrl !== original) return
          this.isFinal = true
          this.downloading = false
          this.speedText = ''
          this.badgeVisible = false
          this.url = original
        })
    },
    stopPreview() {
      clearBadgeTimer()
      activeAbortController?.abort()
      activeAbortController = null
      this.url = ''
      this.originalUrl = ''
      this.thumbUrl = ''
      this.width = 0
      this.height = 0
      this.isFinal = false
      this.downloading = false
      this.speedText = ''
      this.badgeMode = null
      this.badgeVisible = false
      this.progressPercent = 0
    }
  }
})