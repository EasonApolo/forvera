export type ImageLoadProgress = {
  percent: number | null
  loaded: number
  total: number
}

const DB_NAME = 'forvera-image-cache'
const STORE_NAME = 'images'
const DB_VERSION = 1
const MAX_ITEMS = 30
const MAX_BYTES = 50 * 1024 * 1024
const MAX_SINGLE_BYTES = 20 * 1024 * 1024
const MAX_CONCURRENT = 2

export const IMAGE_PRIORITY = {
  HIGH: 10,
  NORMAL: 5,
  LOW: 1,
} as const

export const TRANSPARENT_PLACEHOLDER =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

export const PROGRESS_RING_RADIUS = 9
export const PROGRESS_RING_CIRCUMFERENCE = 2 * Math.PI * PROGRESS_RING_RADIUS
export const BADGE_HOLD_MS = 800

export function progressDashOffset(percent: number | null): number {
  if (percent === null) return PROGRESS_RING_CIRCUMFERENCE * 0.7
  const clamped = Math.max(0, Math.min(100, percent))
  return PROGRESS_RING_CIRCUMFERENCE * (1 - clamped / 100)
}

type CachedRecord = {
  key: string
  blob: Blob
  size: number
  lastUsed: number
}

const memoryUrls = new Map<string, string>()
let dbPromise: Promise<IDBDatabase | null> | null = null

type QueueTask = {
  priority: number
  seq: number
  signal?: AbortSignal
  run: () => Promise<void>
  reject: (reason?: unknown) => void
}

const downloadQueue: QueueTask[] = []
let activeDownloads = 0
let taskSeq = 0

function createAbortError() {
  try {
    return new DOMException('Aborted', 'AbortError')
  } catch {
    const err = new Error('Aborted')
    err.name = 'AbortError'
    return err
  }
}

function drainQueue() {
  while (activeDownloads < MAX_CONCURRENT && downloadQueue.length > 0) {
    const next = downloadQueue.shift()!
    if (next.signal?.aborted) {
      next.reject(createAbortError())
      continue
    }
    activeDownloads += 1
    next
      .run()
      .catch(() => {})
      .finally(() => {
        activeDownloads -= 1
        drainQueue()
      })
  }
}

function enqueueDownload<T>(
  fn: () => Promise<T>,
  priority: number = IMAGE_PRIORITY.NORMAL,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError())
  }

  return new Promise<T>((resolve, reject) => {
    const task: QueueTask = {
      priority,
      seq: ++taskSeq,
      signal,
      reject,
      run: async () => {
        if (signal?.aborted) {
          reject(createAbortError())
          return
        }
        try {
          const result = await fn()
          resolve(result)
        } catch (err) {
          reject(err)
        }
      },
    }

    const onAbort = () => {
      const idx = downloadQueue.indexOf(task)
      if (idx !== -1) {
        downloadQueue.splice(idx, 1)
        reject(createAbortError())
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    downloadQueue.push(task)
    downloadQueue.sort((a, b) => b.priority - a.priority || a.seq - b.seq)
    drainQueue()
  })
}

export function normalizeImageCacheKey(url: string): string {
  if (!url) return ''
  if (url.includes('://')) {
    try {
      const parsed = new URL(url)
      return `${parsed.pathname}${parsed.search}`
    } catch {
      return url
    }
  }
  return url
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (dbPromise) return dbPromise

  dbPromise = new Promise(resolve => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' })
          store.createIndex('lastUsed', 'lastUsed', { unique: false })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })

  return dbPromise
}

function rememberObjectUrl(key: string, blob: Blob): string {
  const existing = memoryUrls.get(key)
  if (existing) return existing
  const objectUrl = URL.createObjectURL(blob)
  memoryUrls.set(key, objectUrl)
  return objectUrl
}

export async function getCachedImageUrl(url: string): Promise<string | null> {
  const key = normalizeImageCacheKey(url)
  if (!key) return null

  const mem = memoryUrls.get(key)
  if (mem) return mem

  const db = await openDb()
  if (!db) return null

  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const req = store.get(key)
      req.onsuccess = () => {
        const record = req.result as CachedRecord | undefined
        if (!record?.blob) {
          resolve(null)
          return
        }
        record.lastUsed = Date.now()
        try {
          store.put(record)
        } catch {
          // ignore touch failure
        }
        resolve(rememberObjectUrl(key, record.blob))
      }
      req.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function pruneCache(db: IDBDatabase): Promise<void> {
  return new Promise(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const req = store.getAll()
      req.onsuccess = () => {
        const records = (req.result as CachedRecord[]) || []
        if (records.length <= MAX_ITEMS) {
          const totalBytes = records.reduce((sum, item) => sum + (item.size || item.blob?.size || 0), 0)
          if (totalBytes <= MAX_BYTES) {
            resolve()
            return
          }
        }

        records.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))
        let totalBytes = records.reduce((sum, item) => sum + (item.size || item.blob?.size || 0), 0)
        let remaining = records.length

        for (const item of records) {
          if (remaining <= MAX_ITEMS && totalBytes <= MAX_BYTES) break
          store.delete(item.key)
          totalBytes -= item.size || item.blob?.size || 0
          remaining -= 1
        }
        resolve()
      }
      req.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

async function putCachedImage(key: string, blob: Blob): Promise<void> {
  if (!key || blob.size <= 0 || blob.size > MAX_SINGLE_BYTES) return
  const db = await openDb()
  if (!db) return

  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const record: CachedRecord = {
        key,
        blob,
        size: blob.size,
        lastUsed: Date.now(),
      }
      const req = store.put(record)
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
    } catch {
      resolve()
    }
  })

  await pruneCache(db)
}

async function readResponseWithProgress(
  response: Response,
  onProgress?: (progress: ImageLoadProgress) => void,
): Promise<Blob> {
  const contentType = response.headers.get('content-type') || 'image/jpeg'
  const total = Number(response.headers.get('content-length') || 0)

  if (!response.body) {
    const blob = await response.blob()
    onProgress?.({ percent: 100, loaded: blob.size, total: blob.size })
    return blob
  }

  const reader = response.body.getReader()
  const chunks: BlobPart[] = []
  let loaded = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      loaded += value.byteLength
      const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : null
      onProgress?.({ percent, loaded, total })
    }
  }

  const blob = new Blob(chunks, { type: contentType })
  onProgress?.({ percent: 100, loaded: blob.size, total: total || blob.size })
  return blob
}

export async function loadThumbImage(
  url: string,
  options?: {
    signal?: AbortSignal
    priority?: number
    onProgress?: (progress: ImageLoadProgress) => void
  },
): Promise<{ url: string; fromCache: boolean }> {
  const key = normalizeImageCacheKey(url)
  const mem = memoryUrls.get(key)
  if (mem) {
    options?.onProgress?.({ percent: 100, loaded: 1, total: 1 })
    return { url: mem, fromCache: true }
  }

  options?.onProgress?.({ percent: 0, loaded: 0, total: 0 })

  return enqueueDownload(
    async () => {
      const cachedMem = memoryUrls.get(key)
      if (cachedMem) {
        options?.onProgress?.({ percent: 100, loaded: 1, total: 1 })
        return { url: cachedMem, fromCache: true }
      }
      const response = await fetch(url, { signal: options?.signal })
      if (!response.ok) {
        throw new Error(`Thumb fetch failed: ${response.status}`)
      }
      const blob = await readResponseWithProgress(response, options?.onProgress)
      return { url: rememberObjectUrl(key, blob), fromCache: false }
    },
    options?.priority ?? IMAGE_PRIORITY.NORMAL,
    options?.signal,
  )
}

export async function loadOriginalImage(
  url: string,
  options?: {
    signal?: AbortSignal
    priority?: number
    onProgress?: (progress: ImageLoadProgress) => void
  },
): Promise<{ url: string; fromCache: boolean }> {
  const key = normalizeImageCacheKey(url)
  const cached = await getCachedImageUrl(url)
  if (cached) {
    options?.onProgress?.({ percent: 100, loaded: 1, total: 1 })
    return { url: cached, fromCache: true }
  }

  options?.onProgress?.({ percent: 0, loaded: 0, total: 0 })

  return enqueueDownload(
    async () => {
      const cachedAgain = await getCachedImageUrl(url)
      if (cachedAgain) {
        options?.onProgress?.({ percent: 100, loaded: 1, total: 1 })
        return { url: cachedAgain, fromCache: true }
      }

      const response = await fetch(url, { signal: options?.signal })
      if (!response.ok) {
        throw new Error(`Image fetch failed: ${response.status}`)
      }

      const blob = await readResponseWithProgress(response, options?.onProgress)
      const objectUrl = rememberObjectUrl(key, blob)
      void putCachedImage(key, blob)
      return { url: objectUrl, fromCache: false }
    },
    options?.priority ?? IMAGE_PRIORITY.HIGH,
    options?.signal,
  )
}

let lazyStylesInjected = false
function ensureLazyImageStyles() {
  if (lazyStylesInjected || typeof document === 'undefined') return
  lazyStylesInjected = true
  const style = document.createElement('style')
  style.textContent = `
.forvera-img-wrap {
  position: relative;
  display: block;
  width: fit-content;
  max-width: 100%;
  margin: 0 auto;
}
.forvera-img-badge {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 26px;
  height: 26px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.56);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  opacity: 0;
  transition: opacity 0.28s ease;
  z-index: 2;
}
.forvera-img-badge.is-visible {
  opacity: 1;
}
.forvera-img-badge svg {
  width: 18px;
  height: 18px;
  display: block;
}
.forvera-img-badge.is-spin svg {
  animation: forvera-badge-spin 0.85s linear infinite;
}
@keyframes forvera-badge-spin {
  to { transform: rotate(360deg); }
}
`
  document.head.appendChild(style)
}

function renderBadgeSvg(mode: 'cache' | 'progress', percent: number | null): string {
  if (mode === 'cache') {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.5 2.5L5.5 13.5h5.5l-1 8 8-11h-5.5l1-8z" fill="currentColor"/></svg>'
  }
  const offset = progressDashOffset(percent).toFixed(2)
  const c = PROGRESS_RING_CIRCUMFERENCE.toFixed(2)
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="${PROGRESS_RING_RADIUS}" fill="none" stroke="currentColor" stroke-opacity="0.25" stroke-width="2.5"/><circle cx="12" cy="12" r="${PROGRESS_RING_RADIUS}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${offset}" transform="rotate(-90 12 12)"/></svg>`
}

export function observeLazyImages(
  container: Element,
  options: {
    getOriginalUrl: (img: HTMLImageElement) => string
    getThumbUrl: (img: HTMLImageElement) => string
    parseSize?: (url: string) => { width: number; height: number } | null
    rootMargin?: string
  },
): () => void {
  ensureLazyImageStyles()
  const images = Array.from(container.querySelectorAll('img')) as HTMLImageElement[]
  const controllers = new Map<HTMLImageElement, AbortController>()
  const hideTimers = new Map<HTMLImageElement, number>()
  const badges = new Map<HTMLImageElement, HTMLSpanElement>()
  let disposed = false

  const getBadge = (img: HTMLImageElement) => {
    const existing = badges.get(img)
    if (existing) return existing

    let wrap = img.parentElement
    if (!wrap || !wrap.classList.contains('forvera-img-wrap')) {
      const span = document.createElement('span')
      span.className = 'forvera-img-wrap'
      img.parentNode?.insertBefore(span, img)
      span.appendChild(img)
      wrap = span
    }

    const badge = document.createElement('span')
    badge.className = 'forvera-img-badge'
    wrap.appendChild(badge)
    badges.set(img, badge)
    return badge
  }

  const showBadge = (img: HTMLImageElement, mode: 'cache' | 'progress', percent: number | null) => {
    const oldTimer = hideTimers.get(img)
    if (oldTimer) {
      window.clearTimeout(oldTimer)
      hideTimers.delete(img)
    }
    const badge = getBadge(img)
    badge.classList.toggle('is-spin', mode === 'progress' && percent === null)
    badge.innerHTML = renderBadgeSvg(mode, percent)
    badge.classList.add('is-visible')
  }

  const hideBadgeSoon = (img: HTMLImageElement) => {
    const oldTimer = hideTimers.get(img)
    if (oldTimer) window.clearTimeout(oldTimer)
    const timer = window.setTimeout(() => {
      if (disposed) return
      const badge = badges.get(img)
      if (badge) {
        badge.classList.remove('is-visible')
        badge.classList.remove('is-spin')
      }
      hideTimers.delete(img)
    }, BADGE_HOLD_MS)
    hideTimers.set(img, timer)
  }

  const hideBadgeNow = (img: HTMLImageElement) => {
    const oldTimer = hideTimers.get(img)
    if (oldTimer) {
      window.clearTimeout(oldTimer)
      hideTimers.delete(img)
    }
    const badge = badges.get(img)
    if (badge) {
      badge.classList.remove('is-visible')
      badge.classList.remove('is-spin')
    }
  }

  const setPlaceholderAspect = (img: HTMLImageElement, originalUrl: string) => {
    const size = options.parseSize?.(originalUrl)
    if (!size) return
    if (!img.style.width) img.style.width = `${size.width}px`
    if (!img.style.aspectRatio) img.style.aspectRatio = `${size.width} / ${size.height}`
  }

  const loadForImage = async (img: HTMLImageElement, observer?: IntersectionObserver) => {
    if (disposed || img.dataset.imgLoaded === '1' || controllers.has(img)) return
    const originalUrl = options.getOriginalUrl(img)
    const thumbUrl = options.getThumbUrl(img)
    if (!originalUrl && !thumbUrl) return

    const controller = new AbortController()
    controllers.set(img, controller)

    try {
      if (originalUrl) {
        const cachedOriginal = await getCachedImageUrl(originalUrl)
        if (disposed || controller.signal.aborted) return
        if (cachedOriginal) {
          img.src = cachedOriginal
          img.dataset.imgLoaded = '1'
          showBadge(img, 'cache', 100)
          hideBadgeSoon(img)
          observer?.unobserve(img)
          return
        }
      }

      if (!thumbUrl) return
      showBadge(img, 'progress', 0)
      const { url: resolvedThumb, fromCache } = await loadThumbImage(thumbUrl, {
        signal: controller.signal,
        priority: IMAGE_PRIORITY.NORMAL,
        onProgress: next => {
          if (disposed || controller.signal.aborted) return
          showBadge(img, 'progress', next.percent)
        },
      })
      if (disposed || controller.signal.aborted) return
      img.src = resolvedThumb
      img.dataset.imgLoaded = '1'
      showBadge(img, fromCache ? 'cache' : 'progress', 100)
      hideBadgeSoon(img)
      observer?.unobserve(img)
    } catch {
      if (!disposed) hideBadgeNow(img)
    } finally {
      if (controllers.get(img) === controller) {
        controllers.delete(img)
      }
    }
  }

  let observer: IntersectionObserver | null = null
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const img = entry.target as HTMLImageElement
          if (entry.isIntersecting) {
            void loadForImage(img, observer || undefined)
          } else {
            const ctrl = controllers.get(img)
            if (ctrl) {
              ctrl.abort()
              controllers.delete(img)
              hideBadgeNow(img)
            }
          }
        }
      },
      { rootMargin: options.rootMargin ?? '200px 0px' },
    )
  }

  for (const img of images) {
    const originalUrl = options.getOriginalUrl(img)
    const thumbUrl = options.getThumbUrl(img)
    if (originalUrl) {
      setPlaceholderAspect(img, originalUrl)
    }

    if (!thumbUrl && img.src && img.src !== TRANSPARENT_PLACEHOLDER) {
      img.dataset.imgLoaded = '1'
      continue
    }

    if (observer) {
      observer.observe(img)
    } else {
      void loadForImage(img)
    }
  }

  return () => {
    disposed = true
    observer?.disconnect()
    for (const ctrl of controllers.values()) {
      ctrl.abort()
    }
    controllers.clear()
    for (const timer of hideTimers.values()) {
      window.clearTimeout(timer)
    }
    hideTimers.clear()
  }
}

export function formatImageProgress(progress: ImageLoadProgress | null): string {
  if (!progress) return ''
  if (progress.percent !== null) return `${progress.percent}%`
  if (progress.loaded > 0) {
    const mb = progress.loaded / (1024 * 1024)
    return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(progress.loaded / 1024)} KB`
  }
  return '0%'
}
