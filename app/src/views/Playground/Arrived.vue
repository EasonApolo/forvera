<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { request } from '../../utils/request'
import { useToastStore } from '../../store/toast'
import Btn from '../../components/Btn.vue'
import Modal from '../../components/Modal.vue'
import Input from '../../components/Input.vue'

type UserRole = 'driver' | 'passenger'

interface OptionItem {
  title: string
  body: string
  role: UserRole
  offsetMin: number
  tag: string
}

interface TagBlock {
  label: string
  left: number
  width: number
  done: boolean
  active: boolean
}

const DRIVER_TAGS = ['准备中', '在路上', '已抵达']
const PASSENGER_TAGS = ['已预约', '在路上', '已抵达']

interface IndexedOption extends OptionItem {
  globalIdx: number
  roleIdx: number
  groupIdx: number
}

interface ChatMessage {
  _id: string
  senderId: string
  title: string
  body: string
  stepIndex: number | null
  readBy: string[]
  createdAt: string
}

const DEVICE_ID_KEY = 'didi_device_id'
const ROLE_STORAGE_KEY = 'didi_role'
const LONG_PRESS_MS = 450
const MOVE_CANCEL_PX = 10
const TIMELINE_MAX = 100
const OPTION_ALIGN_THRESHOLD = 5

const RAINBOW_COLORS = [
  '#ef4444',
  '#f97316',
  '#eab308',
  '#84cc16',
  '#10b981',
  '#06b6d4',
  '#3b82f6',
  '#6366f1',
  '#8b5cf6',
  '#ec4899',
]

function getOrCreateDeviceId(): string {
  let id = localStorage.getItem(DEVICE_ID_KEY)
  if (!id) {
    id = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    localStorage.setItem(DEVICE_ID_KEY, id)
  }
  return id
}

const toastStore = useToastStore()
const deviceId = getOrCreateDeviceId()
const currentRole = ref<UserRole>(
  localStorage.getItem(ROLE_STORAGE_KEY) === 'passenger' ? 'passenger' : 'driver'
)

const publicKey = ref('')
const hasSubscriber = ref(false)
const subscriberCount = ref(0)
const isSubscribedByMe = ref(false)
const isOtherSubscribed = ref(false)
const subLoading = ref(false)

const messages = ref<ChatMessage[]>([])
const options = ref<OptionItem[]>([])
const driverProgress = ref(0)
const passengerProgress = ref(0)
const nowTs = ref(Date.now())

const chatListRef = ref<HTMLElement | null>(null)
const optionRefs = ref<Record<number, HTMLElement | null>>({})

// 长按发送状态
const sendingIdx = ref<number | null>(null)
const pressingIdx = ref<number | null>(null)
let pressTimer: number | null = null
let pressStartX = 0
let pressStartY = 0
let pressTriggered = false
let lastLongPressTs = 0

// 时间轴编辑弹窗
const showEditModal = ref(false)
const editSaving = ref(false)
const editList = ref<OptionItem[]>([])
const selectedEditIdx = ref<number | null>(null)
const timelineTrackRef = ref<HTMLElement | null>(null)
const draggingEditIdx = ref<number | null>(null)
let dragMoved = false

let pollTimer: number | null = null
let clockTimer: number | null = null
let lastMsgCount = 0

const isIos = computed(() => /iPad|iPhone|iPod/.test(navigator.userAgent))
const isStandalone = computed(
  () =>
    window.matchMedia?.('(display-mode: standalone)').matches ||
    Boolean((navigator as any).standalone)
)
const pushSupported = computed(
  () =>
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
)
const needAddToHomeScreen = computed(() => isIos.value && !isStandalone.value)

const orderedOptions = computed<IndexedOption[]>(() => {
  const sorted = options.value
    .map((item, idx) => ({
      ...item,
      role: (item.role === 'passenger' ? 'passenger' : 'driver') as UserRole,
      offsetMin: typeof item.offsetMin === 'number' ? item.offsetMin : idx * 10,
      globalIdx: idx,
      roleIdx: 0,
      groupIdx: 0,
    }))
    .sort((a, b) => a.offsetMin - b.offsetMin)

  let dIdx = 0
  let pIdx = 0
  let dGroup = -1
  let pGroup = -1
  let lastDOffset: number | null = null
  let lastPOffset: number | null = null

  return sorted.map((item) => {
    if (item.role === 'driver') {
      const roleIdx = dIdx++
      if (lastDOffset === null || item.offsetMin - lastDOffset > OPTION_ALIGN_THRESHOLD) {
        dGroup++
      }
      lastDOffset = item.offsetMin
      return { ...item, roleIdx, groupIdx: dGroup }
    }
    const roleIdx = pIdx++
    if (lastPOffset === null || item.offsetMin - lastPOffset > OPTION_ALIGN_THRESHOLD) {
      pGroup++
    }
    lastPOffset = item.offsetMin
    return { ...item, roleIdx, groupIdx: pGroup }
  })
})

const roleOptions = computed<IndexedOption[]>(() =>
  orderedOptions.value.filter((item) => item.role === currentRole.value)
)

const roleOptionGroups = computed<IndexedOption[][]>(() => {
  const groups: IndexedOption[][] = []
  for (const item of roleOptions.value) {
    const last = groups[groups.length - 1]
    if (last && last[0].groupIdx === item.groupIdx) {
      last.push(item)
    } else {
      groups.push([item])
    }
  }
  return groups
})

const timelineMaxMin = computed(() => {
  const maxOpt = orderedOptions.value.reduce((m, o) => Math.max(m, o.offsetMin), 0)
  return Math.max(TIMELINE_MAX, maxOpt)
})

const editMaxMin = computed(() => TIMELINE_MAX)

function getRoleProgress(r: UserRole): number {
  return r === 'driver' ? driverProgress.value : passengerProgress.value
}

function buildTagBlocks(roleFilter: UserRole): TagBlock[] {
  const max = timelineMaxMin.value
  const roleProg = getRoleProgress(roleFilter)
  const activeIdx = roleProg > 0 ? roleProg - 1 : -1
  const items = orderedOptions.value.filter(
    (o) => o.role === roleFilter && o.tag && o.tag.trim().length > 0
  )
  if (!items.length) return []

  const groups: Array<{
    label: string
    start: number
    end: number
    allDone: boolean
    hasActive: boolean
  }> = []
  for (const item of items) {
    const label = item.tag.trim()
    const pos = Math.max(0, Math.min(100, (item.offsetMin / max) * 100))
    const done = item.groupIdx < activeIdx
    const active = item.groupIdx === activeIdx
    const last = groups[groups.length - 1]
    if (last && last.label === label) {
      last.end = Math.max(last.end, pos)
      last.allDone = last.allDone && done
      last.hasActive = last.hasActive || active
    } else {
      groups.push({ label, start: pos, end: pos, allDone: done, hasActive: active })
    }
  }

  return groups.map((g, idx) => {
    const prevEnd = idx > 0 ? groups[idx - 1].end : 0
    const nextStart = idx < groups.length - 1 ? groups[idx + 1].start : 100
    const leftBound = idx === 0 ? Math.max(0, g.start - 10) : (prevEnd + g.start) / 2
    const rightBound =
      idx === groups.length - 1 ? Math.min(100, g.end + 10) : (g.end + nextStart) / 2
    const left = Math.max(0, leftBound)
    const width = Math.max(12, Math.min(100 - left, rightBound - left))
    return { label: g.label, left, width, done: g.allDone && !g.hasActive, active: g.hasActive }
  })
}

const driverTagBlocks = computed<TagBlock[]>(() => buildTagBlocks('driver'))
const passengerTagBlocks = computed<TagBlock[]>(() => buildTagBlocks('passenger'))

const availableTags = computed<string[]>(() =>
  currentRole.value === 'driver' ? DRIVER_TAGS : PASSENGER_TAGS
)

const driverOptions = computed<IndexedOption[]>(() =>
  orderedOptions.value.filter((o) => o.role === 'driver')
)
const passengerOptions = computed<IndexedOption[]>(() =>
  orderedOptions.value.filter((o) => o.role === 'passenger')
)

function computeRoleProgressPercent(list: IndexedOption[], roleProg: number): number {
  if (!list.length || roleProg <= 0) return 0
  const max = timelineMaxMin.value
  let lastPassedPos = -1
  let nextPos = -1
  for (let i = 0; i < list.length; i++) {
    const pos = Math.max(0, Math.min(100, (list[i].offsetMin / max) * 100))
    if (list[i].groupIdx < roleProg) {
      lastPassedPos = pos
    } else if (nextPos === -1) {
      nextPos = pos
    }
  }
  if (lastPassedPos < 0) return 0
  if (nextPos < 0) return Math.min(100, lastPassedPos + Math.max(6, (100 - lastPassedPos) * 0.5))
  return (lastPassedPos + nextPos) / 2
}

const driverProgressPercent = computed(() =>
  computeRoleProgressPercent(driverOptions.value, driverProgress.value)
)
const passengerProgressPercent = computed(() =>
  computeRoleProgressPercent(passengerOptions.value, passengerProgress.value)
)

const selectedEditItem = computed<OptionItem | null>(() => {
  if (selectedEditIdx.value === null) return null
  return editList.value[selectedEditIdx.value] || null
})

// 行内时间段临时覆盖：
// 1) "8点" / "8点半" -> 单击变为 [时] 点 [分]
// 2) "20分钟后" -> 显示实时计算的 HH:mm，单击变为 [分钟] 分钟后
const timeOverrides = ref<Record<string, string>>({})
const editingTimeKey = ref<string | null>(null)
const editingTimeKind = ref<'abs' | 'rel'>('abs')
const editingHour = ref('')
const editingMinute = ref('')
const editingOrigHour = ref('')
const editingOrigMinute = ref('')
const editingRelMinutes = ref('')
const editingOrigRelMinutes = ref('')
const timePairRef = ref<HTMLElement | null>(null)
const hourInputRef = ref<HTMLInputElement | null>(null)
const relInputRef = ref<HTMLInputElement | null>(null)

const INLINE_TIME_REGEX =
  /(\d{1,2}\s*(?:分钟|分|min|m)\s*后|\d{1,2}\s*点(?:\s*半|\s*\d{1,2}\s*分?)?|[零一二两三四五六七八九十]{1,3}\s*点(?:\s*半|\s*[零一二两三四五六七八九十]{1,3}\s*分?)?)/gi

interface TextPart {
  type: 'text' | 'time' | 'rel'
  text: string
  original: string
  relMinutes?: string
  key: string
}

function parseTimeHourMinute(text: string): { hour: string; minute: string } {
  const m = text.trim().match(/^(.+?)\s*点\s*(.*)$/)
  if (!m) return { hour: text.trim(), minute: '' }
  return {
    hour: m[1].trim(),
    minute: m[2].replace(/分$/, '').trim(),
  }
}

function splitTimeParts(rawText: string, prefix: string): TextPart[] {
  if (!rawText) return []
  const parts: TextPart[] = []
  let lastIndex = 0
  let matchIdx = 0
  INLINE_TIME_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_TIME_REGEX.exec(rawText)) !== null) {
    if (match.index > lastIndex) {
      parts.push({
        type: 'text',
        text: resolveTimeTokens(rawText.slice(lastIndex, match.index)),
        original: rawText.slice(lastIndex, match.index),
        key: `${prefix}:t${matchIdx}`,
      })
    }
    const token = match[0]
    const relMatch = token.match(/^(\d+)\s*(?:分钟|分|min|m)\s*后$/i)
    const key = `${prefix}:m${matchIdx}`
    const override = timeOverrides.value[key]

    if (relMatch) {
      const mins = override ? Number(override) : Number(relMatch[1])
      const safeMins = Number.isFinite(mins) && mins >= 0 ? mins : Number(relMatch[1])
      parts.push({
        type: 'rel',
        text: formatHHMM(new Date(nowTs.value + safeMins * 60_000)),
        original: token,
        relMinutes: relMatch[1],
        key,
      })
    } else {
      parts.push({
        type: 'time',
        text: override ? override : token,
        original: token,
        key,
      })
    }
    lastIndex = match.index + token.length
    matchIdx++
  }
  if (lastIndex < rawText.length) {
    parts.push({
      type: 'text',
      text: resolveTimeTokens(rawText.slice(lastIndex)),
      original: rawText.slice(lastIndex),
      key: `${prefix}:end`,
    })
  }
  return parts
}

function applyTimeOverrides(rawText: string, prefix: string, ts = nowTs.value): string {
  if (!rawText) return ''
  let lastIndex = 0
  let matchIdx = 0
  let out = ''
  INLINE_TIME_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_TIME_REGEX.exec(rawText)) !== null) {
    out += resolveTimeTokens(rawText.slice(lastIndex, match.index), ts)
    const token = match[0]
    const relMatch = token.match(/^(\d+)\s*(?:分钟|分|min|m)\s*后$/i)
    const key = `${prefix}:m${matchIdx}`
    const val = timeOverrides.value[key]
    if (relMatch) {
      const mins = val ? Number(val) : Number(relMatch[1])
      const safeMins = Number.isFinite(mins) && mins >= 0 ? mins : Number(relMatch[1])
      out += formatHHMM(new Date(ts + safeMins * 60_000))
    } else {
      out += val ? val : token
    }
    lastIndex = match.index + token.length
    matchIdx++
  }
  out += resolveTimeTokens(rawText.slice(lastIndex), ts)
  return out
}

function startEditInlineTime(part: TextPart) {
  editingTimeKey.value = part.key
  if (part.type === 'rel') {
    editingTimeKind.value = 'rel'
    editingOrigRelMinutes.value = part.relMinutes || '20'
    editingRelMinutes.value = timeOverrides.value[part.key] || ''
    void nextTick(() => {
      const el = Array.isArray(relInputRef.value) ? relInputRef.value[0] : relInputRef.value
      el?.focus()
    })
    return
  }

  editingTimeKind.value = 'abs'
  const parsed = parseTimeHourMinute(part.text)
  const origParsed = parseTimeHourMinute(part.original)
  editingOrigHour.value = origParsed.hour
  editingOrigMinute.value = origParsed.minute || '00'
  editingHour.value = timeOverrides.value[part.key] ? parsed.hour : ''
  editingMinute.value = timeOverrides.value[part.key] ? parsed.minute : ''
  void nextTick(() => {
    const el = Array.isArray(hourInputRef.value) ? hourInputRef.value[0] : hourInputRef.value
    el?.focus()
  })
}

function onInlineTimeBlur(event: FocusEvent, key: string) {
  const pairEl = Array.isArray(timePairRef.value) ? timePairRef.value[0] : timePairRef.value
  const nextTarget = event.relatedTarget as Node | null
  if (pairEl && nextTarget && pairEl.contains(nextTarget)) {
    return
  }
  commitInlineTime(key)
}

function commitInlineTime(key: string) {
  if (editingTimeKind.value === 'rel') {
    const raw = editingRelMinutes.value.trim()
    const num = Number(raw)
    if (!raw || !Number.isFinite(num) || num < 0) {
      delete timeOverrides.value[key]
    } else {
      timeOverrides.value[key] = String(Math.round(num))
    }
    editingTimeKey.value = null
    editingRelMinutes.value = ''
    return
  }

  const h = editingHour.value.trim()
  const m = editingMinute.value.trim()
  if (!h && !m) {
    delete timeOverrides.value[key]
  } else {
    const finalHour = h || editingOrigHour.value
    timeOverrides.value[key] = m ? `${finalHour}点${m}` : `${finalHour}点`
  }
  editingTimeKey.value = null
  editingHour.value = ''
  editingMinute.value = ''
}

function formatHHMM(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function formatMsgTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return formatHHMM(d)
}

function resolveTimeTokens(text: string, ts = nowTs.value): string {
  if (!text) return ''
  const baseDate = new Date(ts)
  let result = text

  result = result.replace(/\{(?:now|时间)\}/gi, () => formatHHMM(baseDate))
  result = result.replace(
    /\{\+\s*(?:(\d+)\s*(?:h|小时))?\s*(?:(\d+)\s*(?:m|min|分钟|分))?\s*\}/gi,
    (match, hStr, mStr) => {
      const h = Number(hStr || 0)
      const m = Number(mStr || 0)
      if (!h && !m) return match
      return formatHHMM(new Date(baseDate.getTime() + (h * 60 + m) * 60_000))
    }
  )
  result = result.replace(/(\d+)\s*(?:小时|h)\s*后/gi, (_m, hStr) =>
    formatHHMM(new Date(baseDate.getTime() + Number(hStr) * 3_600_000))
  )
  result = result.replace(/(\d+)\s*(?:分钟|分|min|m)\s*后/gi, (_m, mStr) =>
    formatHHMM(new Date(baseDate.getTime() + Number(mStr) * 60_000))
  )
  result = result.replace(
    /(\d{1,2})\s*点\s*(半|(\d{1,2})\s*分?)/g,
    (match, hStr, suffix, mStr) => {
      const hour = Number(hStr)
      if (hour < 0 || hour > 23) return match
      let minute = 0
      if (suffix === '半') {
        minute = 30
      } else if (mStr !== undefined) {
        minute = Number(mStr)
        if (minute < 0 || minute > 59) return match
      }
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    }
  )

  return result
}

function getStepColor(idx: number): string {
  return RAINBOW_COLORS[idx % RAINBOW_COLORS.length]
}

function isMyMessage(msg: ChatMessage): boolean {
  return msg.senderId === deviceId
}

function isReadByOther(msg: ChatMessage): boolean {
  return Array.isArray(msg.readBy) && msg.readBy.some((id) => id !== msg.senderId)
}

function toggleRole() {
  const next: UserRole = currentRole.value === 'driver' ? 'passenger' : 'driver'
  currentRole.value = next
  localStorage.setItem(ROLE_STORAGE_KEY, next)
}

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
  const rawData = window.atob(base64)
  const outputArray = new Uint8Array(rawData.length)
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i)
  }
  return outputArray
}

async function scrollChatToBottom() {
  await nextTick()
  if (chatListRef.value) {
    chatListRef.value.scrollTop = chatListRef.value.scrollHeight
  }
}

async function markMessagesRead() {
  if (document.visibilityState !== 'visible') return
  const hasUnread = messages.value.some(
    (m) => m.senderId !== deviceId && !(m.readBy || []).includes(deviceId)
  )
  if (!hasUnread) return
  try {
    await request('arrived/messages/read', 'POST', JSON.stringify({ readerId: deviceId }))
  } catch {
    // 静默忽略
  }
}

async function fetchState(initial = false) {
  try {
    const res = await request(`arrived/state?deviceId=${encodeURIComponent(deviceId)}`, 'GET')
    if (!res) return
    publicKey.value = res.publicKey || publicKey.value
    hasSubscriber.value = Boolean(res.hasSubscriber)
    subscriberCount.value = Number(res.subscriberCount || 0)
    isSubscribedByMe.value = Boolean(res.isSubscribedByMe)
    isOtherSubscribed.value = Boolean(res.isOtherSubscribed)
    driverProgress.value = Number(res.driverProgress || 0)
    passengerProgress.value = Number(res.passengerProgress || 0)
    if (Array.isArray(res.options)) {
      options.value = res.options.map((o: any, idx: number) => ({
        title: o.title || '',
        body: o.body || '',
        role: o.role === 'passenger' ? 'passenger' : 'driver',
        offsetMin: typeof o.offsetMin === 'number' ? o.offsetMin : idx * 10,
        tag: o.tag || '',
      }))
    }
    if (Array.isArray(res.messages)) {
      const nextCount = res.messages.length
      messages.value = res.messages
      if (initial || nextCount > lastMsgCount) {
        lastMsgCount = nextCount
        void scrollChatToBottom()
      }
      void markMessagesRead()
    }
  } catch {
    // 静默忽略
  }
}

// ── 单人订阅 / 取消订阅 ──
async function toggleSubscribe() {
  if (subLoading.value) return
  if (isSubscribedByMe.value) {
    subLoading.value = true
    try {
      const reg = await navigator.serviceWorker.getRegistration('/sw.js')
      const sub = await reg?.pushManager.getSubscription()
      await request(
        'arrived/unsubscribe',
        'POST',
        JSON.stringify({ endpoint: sub?.endpoint || '', deviceId })
      )
      if (sub) await sub.unsubscribe()
      isSubscribedByMe.value = false
      await fetchState()
      toastStore.showToast({ content: '已取消订阅', type: 'OK' })
    } catch {
      toastStore.showToast({ content: '取消失败', type: 'ERR' })
    } finally {
      subLoading.value = false
    }
    return
  }

  if (needAddToHomeScreen.value) {
    toastStore.showToast({ content: 'iPhone 请先添加到主屏幕再打开订阅', type: 'ERR' })
    return
  }
  if (!pushSupported.value) {
    toastStore.showToast({ content: '当前浏览器不支持系统通知', type: 'ERR' })
    return
  }

  subLoading.value = true
  try {
    const perm = await Notification.requestPermission()
    if (perm !== 'granted') {
      toastStore.showToast({ content: '未授予通知权限', type: 'ERR' })
      return
    }
    if (!publicKey.value) await fetchState()
    const reg = await navigator.serviceWorker.register('/sw.js')
    await navigator.serviceWorker.ready
    let sub = await reg.pushManager.getSubscription()
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey.value),
      })
    }
    const subRes = await request('arrived/subscribe', 'POST', JSON.stringify({ ...sub.toJSON(), deviceId }))
    isSubscribedByMe.value = true
    hasSubscriber.value = true
    subscriberCount.value = Number(subRes?.subscriberCount ?? Math.max(1, subscriberCount.value))
    toastStore.showToast({ content: '订阅成功～', type: 'OK' })
  } catch (err: any) {
    toastStore.showToast({ content: `订阅失败：${err?.message || '请重试'}`, type: 'ERR' })
  } finally {
    subLoading.value = false
  }
}

// ── 单侧时间轴编辑器弹窗（司机只编司机，乘客只编乘客） ──
function openEditModal() {
  editList.value = orderedOptions.value
    .filter((o) => o.role === currentRole.value)
    .map((o) => ({
      title: o.title,
      body: o.body || '',
      role: o.role,
      offsetMin: o.offsetMin,
      tag: o.tag || '',
    }))
  selectedEditIdx.value = editList.value.length ? 0 : null
  showEditModal.value = true
}

function getOffsetFromClientX(clientX: number): number {
  const el = timelineTrackRef.value
  if (!el) return 0
  const rect = el.getBoundingClientRect()
  const ratio = Math.max(0.04, Math.min(0.96, (clientX - rect.left) / Math.max(1, rect.width)))
  return Math.round(ratio * TIMELINE_MAX)
}

function onTimelineTrackClick(event: MouseEvent) {
  if (dragMoved) {
    dragMoved = false
    return
  }
  const offsetMin = getOffsetFromClientX(event.clientX)
  const side = currentRole.value
  editList.value.push({
    title: side === 'driver' ? '新司机消息' : '新乘客消息',
    body: '',
    role: side,
    offsetMin,
    tag: '',
  })
  selectedEditIdx.value = editList.value.length - 1
}

function onNodePointerDown(event: PointerEvent, idx: number) {
  event.stopPropagation()
  selectedEditIdx.value = idx
  draggingEditIdx.value = idx
  dragMoved = false
  const target = event.currentTarget as HTMLElement | null
  target?.setPointerCapture?.(event.pointerId)
}

function onNodePointerMove(event: PointerEvent, idx: number) {
  if (draggingEditIdx.value !== idx) return
  dragMoved = true
  editList.value[idx].offsetMin = getOffsetFromClientX(event.clientX)
}

// 为横向时间轴计算错开层级，避免相邻节点重叠
const editNodeLanes = computed<number[]>(() => {
  const order = editList.value
    .map((item, idx) => ({ idx, pos: item.offsetMin }))
    .sort((a, b) => a.pos - b.pos)
  const lastPosByLane: number[] = []
  const lanes = new Array(editList.value.length).fill(0)
  for (const node of order) {
    let lane = 0
    while (lane < lastPosByLane.length && node.pos - lastPosByLane[lane] < 22) {
      lane++
    }
    lanes[node.idx] = lane
    lastPosByLane[lane] = node.pos
  }
  return lanes
})

function getNodeHorizontalStyle(offsetMin: number, lane: number) {
  const pct = Math.max(0, Math.min(100, (offsetMin / editMaxMin.value) * 100))
  const topPx = 20 + lane * 28
  if (pct < 20) {
    return { left: `${Math.max(2, pct)}%`, top: `${topPx}px`, transform: 'translate(0, -50%)' }
  }
  if (pct > 80) {
    return { left: `${Math.min(98, pct)}%`, top: `${topPx}px`, transform: 'translate(-100%, -50%)' }
  }
  return { left: `${pct}%`, top: `${topPx}px`, transform: 'translate(-50%, -50%)' }
}

// 编辑弹窗内：判断某个节点是否和其它节点端点对齐（<= 阈值），用于高亮提示“已成组为并列选项”
const editAlignedFlags = computed<boolean[]>(() => {
  const arr = editList.value
  return arr.map((item, idx) =>
    arr.some((other, oIdx) => oIdx !== idx && Math.abs(other.offsetMin - item.offsetMin) <= OPTION_ALIGN_THRESHOLD)
  )
})

const editTrackHeight = computed(() => {
  const maxLane = editNodeLanes.value.reduce((m, l) => Math.max(m, l), 0)
  return Math.max(76, 48 + maxLane * 28)
})

function onNodePointerUp(event: PointerEvent, idx: number) {
  if (draggingEditIdx.value !== idx) return
  const target = event.currentTarget as HTMLElement | null
  target?.releasePointerCapture?.(event.pointerId)
  draggingEditIdx.value = null
}

function removeEditItem(idx: number) {
  if (editList.value.length <= 1) {
    toastStore.showToast({ content: '至少保留一条消息', type: 'ERR' })
    return
  }
  editList.value.splice(idx, 1)
  selectedEditIdx.value = editList.value.length ? Math.min(idx, editList.value.length - 1) : null
}

async function saveOptions() {
  const myCleaned = editList.value
    .map((m) => ({
      title: m.title.trim(),
      body: m.body.trim(),
      role: currentRole.value,
      offsetMin: Math.max(0, Math.min(120, Math.round(Number(m.offsetMin) || 0))),
      tag: (m.tag || '').trim(),
    }))
    .filter((m) => m.title.length > 0)

  if (!myCleaned.length) {
    toastStore.showToast({ content: '请至少填写一条消息标题', type: 'ERR' })
    return
  }

  // 保留另一侧（非当前身份）的消息，避免互相覆盖或误删
  const otherSide = orderedOptions.value
    .filter((o) => o.role !== currentRole.value)
    .map((o) => ({
      title: o.title,
      body: o.body || '',
      role: o.role,
      offsetMin: o.offsetMin,
      tag: o.tag || '',
    }))

  const merged = [...otherSide, ...myCleaned].sort((a, b) => a.offsetMin - b.offsetMin)

  editSaving.value = true
  try {
    await request('arrived/options', 'POST', JSON.stringify({ messages: merged }))
    options.value = merged
    showEditModal.value = false
    toastStore.showToast({ content: '已保存～', type: 'OK' })
  } catch {
    toastStore.showToast({ content: '保存失败', type: 'ERR' })
  } finally {
    editSaving.value = false
  }
}

// ── 长按发送 ──
function setOptionRef(el: any, idx: number) {
  optionRefs.value[idx] = el instanceof HTMLElement ? el : null
}

function cancelLongPress() {
  if (pressTimer) {
    window.clearTimeout(pressTimer)
    pressTimer = null
  }
  pressingIdx.value = null
}

function onCardPointerDown(event: PointerEvent, idx: number) {
  if (sendingIdx.value !== null) return
  if (event.button !== 0 && event.pointerType === 'mouse') return
  cancelLongPress()
  pressTriggered = false
  pressStartX = event.clientX
  pressStartY = event.clientY
  pressingIdx.value = idx
  pressTimer = window.setTimeout(() => {
    pressTimer = null
    pressTriggered = true
    lastLongPressTs = Date.now()
    pressingIdx.value = null
    void sendOption(idx)
  }, LONG_PRESS_MS)
}

function onCardPointerMove(event: PointerEvent) {
  if (pressingIdx.value === null) return
  const dx = Math.abs(event.clientX - pressStartX)
  const dy = Math.abs(event.clientY - pressStartY)
  if (dx > MOVE_CANCEL_PX || dy > MOVE_CANCEL_PX) {
    cancelLongPress()
  }
}

function onInlineTimeClick(part: TextPart) {
  if (pressTriggered || Date.now() - lastLongPressTs < 600) return
  startEditInlineTime(part)
}

function onCardPointerUp() {
  if (!pressTriggered && pressingIdx.value !== null) {
    cancelLongPress()
  }
}

async function sendOption(globalIdx: number) {
  const item = orderedOptions.value.find((o) => o.globalIdx === globalIdx)
  if (!item) return

  const now = Date.now()
  nowTs.value = now
  navigator.vibrate?.(50)

  const resolvedTitle = applyTimeOverrides(item.title, `${globalIdx}:title`, now)
  const resolvedBody = applyTimeOverrides(item.body, `${globalIdx}:body`, now)

  sendingIdx.value = globalIdx
  try {
    const res = await request(
      'arrived/send',
      'POST',
      JSON.stringify({
        senderId: deviceId,
        title: resolvedTitle,
        body: resolvedBody,
        stepIndex: globalIdx,
        role: item.role,
        roleStepIndex: item.groupIdx,
      })
    )
    if (res?.message) {
      messages.value.push(res.message)
      lastMsgCount = messages.value.length
      void scrollChatToBottom()
    }
    if (typeof res?.driverProgress === 'number') {
      driverProgress.value = res.driverProgress
    }
    if (typeof res?.passengerProgress === 'number') {
      passengerProgress.value = res.passengerProgress
    }
    toastStore.showToast({
      content: res?.pushed ? '已发送并推送提醒' : '已发送',
      type: 'OK',
    })
  } catch {
    toastStore.showToast({ content: '发送失败', type: 'ERR' })
  } finally {
    sendingIdx.value = null
  }
}

async function resetProgress() {
  try {
    await request('arrived/progress/reset', 'POST')
    driverProgress.value = 0
    passengerProgress.value = 0
    messages.value = []
    lastMsgCount = 0
    toastStore.showToast({ content: '已重置并清空会话', type: 'OK' })
  } catch {
    toastStore.showToast({ content: '重置失败', type: 'ERR' })
  }
}

function refreshClock() {
  nowTs.value = Date.now()
}

function handleVisibilityChange() {
  if (document.visibilityState === 'visible') {
    refreshClock()
    void fetchState()
  }
}

onMounted(async () => {
  refreshClock()
  await fetchState(true)
  pollTimer = window.setInterval(() => {
    void fetchState()
  }, 3000)
  clockTimer = window.setInterval(refreshClock, 5000)
  document.addEventListener('visibilitychange', handleVisibilityChange)
  window.addEventListener('pageshow', refreshClock)
  window.addEventListener('focus', refreshClock)
})

onBeforeUnmount(() => {
  cancelLongPress()
  if (pollTimer) window.clearInterval(pollTimer)
  if (clockTimer) window.clearInterval(clockTimer)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  window.removeEventListener('pageshow', refreshClock)
  window.removeEventListener('focus', refreshClock)
})
</script>

<template>
  <div class="didi-page">
    <!-- 顶部栏 -->
    <header class="top-bar">
      <div class="title-group">
        <span class="page-title">🚗 滴滴打车</span>
      </div>
      <div class="top-actions">
        <Btn small @click="toggleRole">
          {{ currentRole === 'driver' ? '我是司机' : '我是乘客' }}
        </Btn>
        <Btn small @click="resetProgress">清空对话</Btn>
        <Btn small :loading="subLoading" @click="toggleSubscribe">
          {{ isSubscribedByMe ? '取消订阅' : '订阅' }}
        </Btn>
        <div class="sub-badges">
          <span class="sub-badge">
            <span class="status-dot" :class="{ on: isSubscribedByMe }" />
            我
          </span>
          <span class="sub-badge">
            <span class="status-dot" :class="{ on: isOtherSubscribed }" />
            对方
          </span>
        </div>
      </div>
    </header>

    <!-- 上半部分：聊天气泡 -->
    <section ref="chatListRef" class="chat-panel">
      <div v-if="!messages.length" class="chat-empty">还没有消息，长按下方卡片发送吧</div>
      <div
        v-for="msg in messages"
        :key="msg._id"
        class="bubble-row"
        :class="{ mine: isMyMessage(msg) }"
      >
        <div class="bubble" :class="{ mine: isMyMessage(msg) }">
          <div class="bubble-title">{{ msg.title }}</div>
          <div v-if="msg.body" class="bubble-body">{{ msg.body }}</div>
        </div>
        <div class="bubble-meta">
          <span>{{ formatMsgTime(msg.createdAt) }}</span>
          <span
            v-if="isMyMessage(msg)"
            class="read-tag"
            :class="{ read: isReadByOther(msg) }"
          >
            {{ isReadByOther(msg) ? '已读' : '未读' }}
          </span>
        </div>
      </div>
    </section>

    <!-- 中间：司机 / 乘客双细进度条 -->
    <section class="timeline-bar">
      <!-- 司机 -->
      <div class="tl-lane">
        <span class="tl-side-label driver">🚗 司机</span>
        <div class="tl-lane-body">
          <div class="tl-tag-row">
            <div
              v-for="(block, bIdx) in driverTagBlocks"
              :key="`d-${bIdx}-${block.label}`"
              class="tl-tag-block driver"
              :class="{ done: block.done, active: block.active }"
              :style="{ left: `${block.left}%`, width: `${block.width}%` }"
            >
              {{ block.label }}
            </div>
          </div>
          <div class="tl-track">
            <div class="tl-fill driver" :style="{ width: `${driverProgressPercent}%` }" />
            <div
              v-for="opt in driverOptions"
              :key="opt.globalIdx"
              class="tl-node"
              :class="{
                sent: opt.groupIdx < driverProgress - 1,
                passed: opt.groupIdx === driverProgress - 1,
              }"
              :style="{
                left: `${(opt.offsetMin / timelineMaxMin) * 100}%`,
                background: opt.groupIdx < driverProgress - 1 ? '#9ca3af' : getStepColor(opt.globalIdx),
              }"
              :title="`司机${opt.tag ? ` [${opt.tag}]` : ''}：${opt.title}`"
            />
          </div>
        </div>
      </div>

      <!-- 乘客 -->
      <div class="tl-lane">
        <span class="tl-side-label passenger">🙋 乘客</span>
        <div class="tl-lane-body">
          <div class="tl-track">
            <div class="tl-fill passenger" :style="{ width: `${passengerProgressPercent}%` }" />
            <div
              v-for="opt in passengerOptions"
              :key="opt.globalIdx"
              class="tl-node"
              :class="{
                sent: opt.groupIdx < passengerProgress - 1,
                passed: opt.groupIdx === passengerProgress - 1,
              }"
              :style="{
                left: `${(opt.offsetMin / timelineMaxMin) * 100}%`,
                background: opt.groupIdx < passengerProgress - 1 ? '#9ca3af' : getStepColor(opt.globalIdx),
              }"
              :title="`乘客${opt.tag ? ` [${opt.tag}]` : ''}：${opt.title}`"
            />
          </div>
          <div class="tl-tag-row">
            <div
              v-for="(block, bIdx) in passengerTagBlocks"
              :key="`p-${bIdx}-${block.label}`"
              class="tl-tag-block passenger"
              :class="{ done: block.done, active: block.active }"
              :style="{ left: `${block.left}%`, width: `${block.width}%` }"
            >
              {{ block.label }}
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 下半部分：当前身份对应的可选消息（长按发送） -->
    <section class="options-panel">
      <div class="options-header">
        <Btn small @click="openEditModal">编辑</Btn>
      </div>

      <div v-if="!roleOptions.length" class="options-empty">
        当前「{{ currentRole === 'driver' ? '司机' : '乘客' }}」暂无可选消息，点击「编辑」在时间轴添加
      </div>

      <div v-else class="options-list">
        <div
          v-for="(group, gIdx) in roleOptionGroups"
          :key="`g-${gIdx}`"
          class="option-row"
          :class="{ multi: group.length > 1 }"
        >
          <div
            v-for="item in group"
            :key="item.globalIdx"
            :ref="(el) => setOptionRef(el, item.globalIdx)"
            class="step-card"
            :class="{
              sent: item.groupIdx < getRoleProgress(item.role),
              pressing: pressingIdx === item.globalIdx,
              sending: sendingIdx === item.globalIdx,
              compact: group.length > 1,
            }"
            :style="item.groupIdx < getRoleProgress(item.role) ? undefined : { background: getStepColor(item.globalIdx) }"
            @pointerdown="onCardPointerDown($event, item.globalIdx)"
            @pointermove="onCardPointerMove"
            @pointerup="onCardPointerUp"
            @pointercancel="cancelLongPress"
            @pointerleave="cancelLongPress"
            @contextmenu.prevent
          >
            <div class="press-progress" />
            <div class="step-card-inner">
              <div class="step-card-head">
                <span v-if="item.groupIdx < getRoleProgress(item.role)" class="step-num">✓</span>
                <span class="step-card-title">
                  <template v-for="part in splitTimeParts(item.title, `${item.globalIdx}:title`)" :key="part.key">
                    <template v-if="part.type === 'rel'">
                      <span
                        v-if="editingTimeKey === part.key"
                        ref="timePairRef"
                        class="inline-time-pair"
                        @pointerdown.stop
                        @click.stop
                      >
                        <input
                          ref="relInputRef"
                          v-model="editingRelMinutes"
                          type="number"
                          inputmode="numeric"
                          min="0"
                          class="inline-time-input rel"
                          :placeholder="editingOrigRelMinutes"
                          @blur="onInlineTimeBlur($event, part.key)"
                          @keydown.enter.prevent="commitInlineTime(part.key)"
                        />
                        <span class="inline-time-sep">分钟后</span>
                      </span>
                      <span
                        v-else
                        class="inline-time-token"
                        @click.stop="onInlineTimeClick(part)"
                      >{{ part.text }}</span>
                    </template>
                    <template v-else-if="part.type === 'time'">
                      <span
                        v-if="editingTimeKey === part.key"
                        ref="timePairRef"
                        class="inline-time-pair"
                        @pointerdown.stop
                        @click.stop
                      >
                        <input
                          ref="hourInputRef"
                          v-model="editingHour"
                          type="text"
                          class="inline-time-input"
                          :placeholder="editingOrigHour"
                          @blur="onInlineTimeBlur($event, part.key)"
                          @keydown.enter.prevent="commitInlineTime(part.key)"
                        />
                        <span class="inline-time-sep">点</span>
                        <input
                          v-model="editingMinute"
                          type="text"
                          class="inline-time-input minute"
                          :placeholder="editingOrigMinute"
                          @blur="onInlineTimeBlur($event, part.key)"
                          @keydown.enter.prevent="commitInlineTime(part.key)"
                        />
                      </span>
                      <span
                        v-else
                        class="inline-time-token"
                        @click.stop="onInlineTimeClick(part)"
                      >{{ part.text }}</span>
                    </template>
                    <span v-else>{{ part.text }}</span>
                  </template>
                </span>
                <span v-if="sendingIdx === item.globalIdx" class="step-badge">发送中</span>
              </div>
              <div v-if="item.body" class="step-card-body">
                <template v-for="part in splitTimeParts(item.body, `${item.globalIdx}:body`)" :key="part.key">
                  <template v-if="part.type === 'rel'">
                    <span
                      v-if="editingTimeKey === part.key"
                      ref="timePairRef"
                      class="inline-time-pair"
                      @pointerdown.stop
                      @click.stop
                    >
                      <input
                        ref="relInputRef"
                        v-model="editingRelMinutes"
                        type="number"
                        inputmode="numeric"
                        min="0"
                        class="inline-time-input rel"
                        :placeholder="editingOrigRelMinutes"
                        @blur="onInlineTimeBlur($event, part.key)"
                        @keydown.enter.prevent="commitInlineTime(part.key)"
                      />
                      <span class="inline-time-sep">分钟后</span>
                    </span>
                    <span
                      v-else
                      class="inline-time-token"
                      @click.stop="onInlineTimeClick(part)"
                    >{{ part.text }}</span>
                  </template>
                  <template v-else-if="part.type === 'time'">
                    <span
                      v-if="editingTimeKey === part.key"
                      ref="timePairRef"
                      class="inline-time-pair"
                      @pointerdown.stop
                      @click.stop
                    >
                      <input
                        ref="hourInputRef"
                        v-model="editingHour"
                        type="text"
                        class="inline-time-input"
                        :placeholder="editingOrigHour"
                        @blur="onInlineTimeBlur($event, part.key)"
                        @keydown.enter.prevent="commitInlineTime(part.key)"
                      />
                      <span class="inline-time-sep">点</span>
                      <input
                        v-model="editingMinute"
                        type="text"
                        class="inline-time-input minute"
                        :placeholder="editingOrigMinute"
                        @blur="onInlineTimeBlur($event, part.key)"
                        @keydown.enter.prevent="commitInlineTime(part.key)"
                      />
                    </span>
                    <span
                      v-else
                      class="inline-time-token"
                      @click.stop="onInlineTimeClick(part)"
                    >{{ part.text }}</span>
                  </template>
                  <span v-else>{{ part.text }}</span>
                </template>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 时间轴编辑弹窗（仅编辑当前身份的消息） -->
    <Modal
      v-model:show="showEditModal"
      :title="currentRole === 'driver' ? '编辑司机消息' : '编辑乘客消息'"
      :close-on-mask="false"
      confirm-text="保存"
      :confirm-loading="editSaving"
      @confirm="saveOptions"
    >
      <div class="modal-form">
        <!-- 横向固定长度轴（重叠节点自动上下错开） -->
        <div
          ref="timelineTrackRef"
          class="tl-editor-track horizontal"
          :style="{ height: `${editTrackHeight}px` }"
          @click="onTimelineTrackClick"
        >
          <div class="tl-horiz-line" />

          <div
            v-for="(item, idx) in editList"
            :key="idx"
            class="tl-edit-node horizontal"
            :class="{ active: selectedEditIdx === idx, aligned: editAlignedFlags[idx] }"
            :style="getNodeHorizontalStyle(item.offsetMin, editNodeLanes[idx] || 0)"
            @click.stop="selectedEditIdx = idx"
            @pointerdown="onNodePointerDown($event, idx)"
            @pointermove="onNodePointerMove($event, idx)"
            @pointerup="onNodePointerUp($event, idx)"
          >
            <span class="tl-dot" :style="{ background: getStepColor(idx) }" />
            <span class="tl-pill">
              {{ item.title }}
            </span>
          </div>
        </div>

        <!-- 选中节点编辑器 -->
        <div v-if="selectedEditItem && selectedEditIdx !== null" class="node-editor">
          <div class="editor-field">
            <label class="editor-field-label">标签</label>
            <div class="tag-chips-row">
              <button
                v-for="t in availableTags"
                :key="t"
                type="button"
                class="mini-btn"
                :class="{ active: selectedEditItem.tag === t }"
                @click="selectedEditItem.tag = selectedEditItem.tag === t ? '' : t"
              >
                {{ t }}
              </button>
            </div>
            <button
              type="button"
              class="mini-btn danger"
              @click="removeEditItem(selectedEditIdx)"
            >
              删除
            </button>
          </div>
          <div class="editor-field">
            <label class="editor-field-label">标题</label>
            <Input
              class="editor-field-control"
              v-model="selectedEditItem.title"
              placeholder="支持 20分钟后 / 9点30 / 8点半"
              :small="true"
            />
          </div>
          <div class="editor-field">
            <label class="editor-field-label">描述</label>
            <Input
              class="editor-field-control"
              v-model="selectedEditItem.body"
              placeholder="选填"
              :small="true"
            />
          </div>
        </div>
      </div>
    </Modal>
  </div>
</template>

<style scoped lang="less">
.didi-page {
  height: 100dvh;
  max-height: 100dvh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
  color: var(--text);
  overflow: hidden;
  box-sizing: border-box;
}

.top-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: max(0.6rem, env(safe-area-inset-top)) 0.85rem 0.55rem;
  border-bottom: 1px solid var(--border-light);
}

.title-group {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;

  .page-title {
    font-size: 1.1rem;
    font-weight: 700;
  }

  .sub-dot {
    font-size: 11px;
    padding: 0.1rem 0.45rem;
    border-radius: 999px;
    background: rgba(127, 127, 127, 0.16);
    color: var(--text-secondary);

    &.on {
      background: rgba(16, 185, 129, 0.18);
      color: #059669;
    }
  }
}

/* 上半部分：聊天气泡 */
.chat-panel {
  flex: 1 1 40%;
  min-height: 0;
  overflow-y: auto;
  padding: 0.75rem 0.85rem;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.chat-empty {
  margin: auto;
  font-size: 13px;
  color: var(--text-secondary);
}

.bubble-row {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.15rem;

  &.mine {
    align-items: flex-end;
  }
}

.bubble {
  max-width: 82%;
  padding: 0.55rem 0.85rem;
  border-radius: 0.9rem 0.9rem 0.9rem 0.25rem;
  background: var(--card-bg);
  border: 1px solid var(--border-light);
  text-align: left;
  word-break: break-word;

  &.mine {
    border-radius: 0.9rem 0.9rem 0.25rem 0.9rem;
    background: var(--primary-color);
    border-color: var(--primary-color);
    color: #fff;
  }

  .bubble-title {
    font-size: 14px;
    font-weight: 600;
    line-height: 1.35;
  }

  .bubble-body {
    font-size: 12px;
    opacity: 0.9;
    margin-top: 0.15rem;
    line-height: 1.4;
  }
}

.bubble-meta {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 11px;
  color: var(--text-secondary);
  padding: 0 0.2rem;

  .read-tag.read {
    color: #059669;
    font-weight: 600;
  }
}

/* 中间：双细进度条时间轴 */
.timeline-bar {
  flex: 0 0 auto;
  padding: 0.5rem 0.85rem;
  border-top: 1px solid var(--border-light);
  border-bottom: 1px solid var(--border-light);
  background: var(--card-bg);
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
}

.tl-lane {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.tl-lane-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.tl-side-label {
  flex: 0 0 48px;
  font-size: 10px;
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
}

.tl-tag-row {
  position: relative;
  height: 16px;
}

.tl-tag-block {
  position: absolute;
  top: 0;
  height: 16px;
  line-height: 16px;
  font-size: 10px;
  font-weight: 600;
  text-align: center;
  border-radius: 4px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  box-sizing: border-box;
  padding: 0 4px;

  &.driver {
    background: rgba(59, 130, 246, 0.14);
    color: #2563eb;

    &.active {
      background: rgba(59, 130, 246, 0.28);
      color: #1d4ed8;
    }
  }

  &.passenger {
    background: rgba(236, 72, 153, 0.14);
    color: #db2777;

    &.active {
      background: rgba(236, 72, 153, 0.28);
      color: #be185d;
    }
  }

  &.done {
    opacity: 0.38;
  }
}

.step-tag-chip {
  font-size: 11px;
  font-weight: 600;
  padding: 0.1rem 0.45rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
  flex-shrink: 0;
}

.pill-tag {
  font-size: 10px;
  font-weight: 600;
  padding: 0 4px;
  margin-right: 3px;
  border-radius: 3px;
  background: rgba(59, 130, 246, 0.15);
  color: #2563eb;
}

.tag-chips-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.tl-track {
  position: relative;
  height: 4px;
  border-radius: 999px;
  background: rgba(127, 127, 127, 0.2);
}

.tl-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.35s ease;

  &.driver {
    background: #3b82f6;
  }

  &.passenger {
    background: #ec4899;
  }
}

.sub-badges {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 2px;
}

.sub-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  line-height: 1.1;
  color: var(--text-secondary);
  white-space: nowrap;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #9ca3af;
  flex-shrink: 0;

  &.on {
    background: var(--primary-color);
  }
}

.top-actions {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  flex-shrink: 0;
}

.tl-node {
  position: absolute;
  top: 50%;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 1.5px solid var(--card-bg);
  transform: translate(-50%, -50%);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 0.2s ease, opacity 0.2s ease, background-color 0.2s ease;

  &.sent {
    opacity: 0.45;
  }

  &.passed {
    transform: translate(-50%, -50%) scale(1.2);
  }
}

/* 下半部分：可选消息大卡片 */
.options-panel {
  flex: 1 1 50%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 0.55rem 0.65rem max(0.75rem, env(safe-area-inset-bottom));
  box-sizing: border-box;
}

.options-header {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  padding: 0 0.15rem 0.45rem;
}

.options-empty {
  margin: auto;
  font-size: 13px;
  color: var(--text-secondary);
  text-align: center;
  padding: 1rem;
}

.options-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
  padding-bottom: 1.5rem;
}

.option-row {
  display: flex;
  width: 100%;
  flex-shrink: 0;
  gap: 0.5rem;

  &.multi > .step-card {
    flex: 1;
    min-width: 0;
  }
}

.step-card {
  position: relative;
  width: 100%;
  flex-shrink: 0;
  min-height: 92px;
  border-radius: 0.9rem;
  color: #fff;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  touch-action: pan-y;
  cursor: pointer;
  display: flex;
  align-items: center;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.1);
  transition:
    min-height 0.35s ease,
    background-color 0.35s ease,
    opacity 0.35s ease,
    transform 0.15s ease,
    box-shadow 0.35s ease;

  &.compact .step-card-inner {
    padding: 0.85rem 0.75rem;
  }

  &.compact .step-card-title {
    font-size: 1.02rem;
  }

  &.pressing {
    transform: scale(0.985);

    .press-progress {
      width: 100%;
      transition: width 0.45s linear;
    }
  }

  &.sent {
    min-height: 44px;
    background: rgba(127, 127, 127, 0.22);
    color: var(--text-secondary);
    box-shadow: none;
    opacity: 0.8;

    .step-card-inner {
      padding: 0.55rem 0.95rem;
      gap: 0.1rem;
    }

    .step-card-title {
      font-size: 0.95rem;
      font-weight: 500;
      text-decoration: line-through;
    }

    .step-card-body {
      display: none;
    }

    .step-num {
      background: rgba(127, 127, 127, 0.25);
      color: var(--text-secondary);
      font-size: 11px;
      padding: 0.1rem 0.4rem;
    }
  }
}

.press-progress {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 0;
  background: rgba(255, 255, 255, 0.28);
  pointer-events: none;
}

.step-card-inner {
  position: relative;
  z-index: 1;
  width: 100%;
  padding: 1rem 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  box-sizing: border-box;
  text-align: left;
}

.step-card-head {
  display: flex;
  align-items: center;
  gap: 0.55rem;
}

.step-num {
  font-size: 11px;
  font-weight: 700;
  padding: 0.15rem 0.5rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.26);
  flex-shrink: 0;
}

.step-card-title {
  font-size: 1.22rem;
  font-weight: 700;
  line-height: 1.25;
  flex: 1;
  word-break: break-word;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
}

.step-card-body {
  font-size: 0.9rem;
  opacity: 0.95;
  line-height: 1.35;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}

.inline-time-token {
  display: inline;
  border-bottom: 1.5px dashed rgba(255, 255, 255, 0.75);
  padding: 0 2px 1px;
  cursor: text;
}

.step-card.sent .inline-time-token {
  border-bottom-color: currentColor;
}

.inline-time-pair {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  vertical-align: -2px;
  background: #ffffff;
  color: #111827;
  border-radius: 999px;
  padding: 2px 8px;
  margin: 0 3px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16);
  text-shadow: none;
  line-height: 1.2;
  position: relative;
  z-index: 5;
}

.inline-time-sep {
  font-size: 0.78em;
  font-weight: 600;
  color: #6b7280;
  padding: 0 1px;
}

.inline-time-input {
  width: 2.1em;
  font: inherit;
  font-size: 0.85em;
  font-weight: 700;
  text-align: center;
  color: #111827;
  background: transparent;
  border: none;
  border-bottom: 1.5px solid #d1d5db;
  border-radius: 0;
  padding: 1px 0;
  outline: none;
  text-shadow: none;
  -webkit-appearance: none;
  appearance: none;

  &::placeholder {
    color: #9ca3af;
    font-weight: 500;
  }

  &.minute {
    width: 2.5em;
  }

  &.rel {
    width: 2.6em;
  }

  &:focus {
    border-bottom-color: #2563eb;
  }
}

.step-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 0.12rem 0.45rem;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.28);
}

/* 时间轴编辑弹窗 */
.modal-form {
  display: flex;
  flex-direction: column;
  gap: 0.45rem;
  text-align: left;
  max-height: 68dvh;
  overflow-y: auto;
}

.tl-edit-head {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-secondary);
}

.tl-editor-track {
  position: relative;
  width: 100%;
  flex-shrink: 0;
  border-radius: 0.65rem;
  border: 1px solid var(--border-light);
  background: rgba(127, 127, 127, 0.06);
  cursor: crosshair;
  overflow: hidden;
  touch-action: none;
}

.tl-horiz-line {
  position: absolute;
  left: 8px;
  right: 8px;
  top: 20px;
  height: 2px;
  background: var(--border-light);
}

.tl-edit-node.horizontal {
  position: absolute;
  transform: translate(-50%, -50%);
  display: flex;
  align-items: center;
  gap: 0.25rem;
  max-width: 110px;
  cursor: grab;
  z-index: 2;
  white-space: nowrap;

  &:active {
    cursor: grabbing;
  }

  &.aligned .tl-dot {
    box-shadow: 0 0 0 2px #f59e0b, 0 1px 4px rgba(0, 0, 0, 0.25);
  }

  &.aligned .tl-pill {
    border-style: dashed;
    border-color: #f59e0b;
  }

  &.active .tl-pill {
    border-color: var(--primary-color);
    box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.28);
  }
}

.tl-single-line {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 24px;
  width: 2px;
  background: var(--border-light);
}

.tl-edit-node.single {
  left: 18px;
  right: 12px;
  max-width: none;
  flex-direction: row;
}

.editor-field {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 0.5rem;
}

.editor-field-label {
  flex: 0 0 34px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.editor-field-control {
  flex: 1;
  min-width: 0;
}

.tag-chips-row {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 0.3rem;
}

.tl-center-line {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 2px;
  background: var(--border-light);
  transform: translateX(-50%);
}

.tl-tick {
  position: absolute;
  left: 0;
  right: 0;
  border-top: 1px dashed rgba(127, 127, 127, 0.22);
  pointer-events: none;

  .tl-tick-label {
    position: absolute;
    left: 50%;
    top: -8px;
    transform: translateX(-50%);
    font-size: 10px;
    padding: 0 4px;
    background: var(--card-bg);
    color: var(--text-secondary);
    border-radius: 4px;
  }
}

.tl-edit-node {
  position: absolute;
  transform: translateY(-50%);
  display: flex;
  align-items: center;
  gap: 0.3rem;
  max-width: 46%;
  cursor: grab;
  z-index: 2;

  &:active {
    cursor: grabbing;
  }

  &.driver {
    right: calc(50% + 4px);
    flex-direction: row-reverse;
  }

  &.passenger {
    left: calc(50% + 4px);
    flex-direction: row;
  }

  &.aligned .tl-dot {
    box-shadow: 0 0 0 2px #f59e0b, 0 1px 4px rgba(0, 0, 0, 0.25);
  }

  &.aligned .tl-pill {
    border-style: dashed;
    border-color: #f59e0b;
  }

  &.active .tl-pill {
    border-color: var(--primary-color);
    box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.28);
  }
}

.tl-dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  flex-shrink: 0;
  border: 2px solid #fff;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);
}

.tl-pill {
  font-size: 11px;
  line-height: 1.2;
  padding: 0.22rem 0.45rem;
  border-radius: 0.5rem;
  background: var(--card-bg);
  border: 1px solid var(--border-light);
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  .pill-time {
    color: var(--text-secondary);
    margin-right: 0.2rem;
  }
}

.node-editor {
  border: 1px solid var(--border-light);
  border-radius: 0.6rem;
  padding: 0.45rem 0.55rem;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  flex-shrink: 0;
}

.node-editor-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.role-toggle-mini {
  display: flex;
  gap: 0.35rem;
}

.offset-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-secondary);

  .offset-input {
    width: 72px;
    padding: 0.25rem 0.45rem;
    border: 1px solid var(--border-light);
    border-radius: 0.4rem;
    background: var(--bg);
    color: var(--text);
    font-size: 12px;
  }
}

.mini-btn {
  border: 1px solid var(--border-light);
  background: var(--bg);
  color: var(--text);
  border-radius: 0.4rem;
  padding: 0.2rem 0.5rem;
  font-size: 12px;
  cursor: pointer;

  &.active {
    border-color: var(--primary-color);
    color: var(--primary-color);
    font-weight: 600;
  }

  &.danger {
    color: #dc2626;
  }
}
</style>
