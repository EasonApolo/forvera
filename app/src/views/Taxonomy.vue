<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import List from '@/components/layout/List.vue'
import PageHeader from '@/components/layout/PageHeader.vue'
import Btn from '@/components/Btn.vue'
import Input from '@/components/Input.vue'
import Text from '@/components/Text.vue'
import Textarea from '@/components/Textarea.vue'
import FileInput from '@/components/FileInput.vue'
import { useTaxonomyStore, type TaxonomyNode } from '@/store/taxonomy'
import { useUserStore } from '@/store/user'
import { storeToRefs } from 'pinia'
import { useImageStore } from '@/store/image'
import { useToastStore } from '@/store/toast'
import { toViewerOriginalUrl, toViewerThumbUrl } from '@/components/imageViewer'

type FlatNode = {
  node: TaxonomyNode
  depth: number
}

type DropPosition = 'before' | 'inside' | 'after'

const taxonomyStore = useTaxonomyStore()
const userStore = useUserStore()
const imageStore = useImageStore()
const toastStore = useToastStore()
const { isAdmin } = storeToRefs(userStore)

const loading = ref(false)
const draggingId = ref<string | null>(null)
const dropTarget = ref<{ id: string; position: DropPosition } | null>(null)
const collapsedNodeIds = ref(new Set<string>())
const hasLoadedCollapseState = ref(false)
const searchKeyword = ref('')
const searchPanelVisible = ref(false)

const modal = reactive({
  show: false,
  editingId: '' as string,
  createdTime: '',
  parent: null as string | null,
  title: '',
  description: '',
  defaultOpen: false,
  images: [] as string[],
  files: [] as File[],
  saving: false,
})

const preview = reactive({
  show: false,
  nodeId: '',
  title: '',
  description: '',
  images: [] as string[],
  createdTime: '',
  updatedTime: '',
  position: '',
})

const nodes = computed(() => taxonomyStore.nodes)

const leafNodeCount = computed(() => nodes.value.filter(node => !childMap.value.has(node._id)).length)

const orderNodeCount = computed(() => nodes.value.filter(node => node.title.endsWith('目')).length)

const idMap = computed(() => {
  const map = new Map<string, TaxonomyNode>()
  nodes.value.forEach(node => map.set(node._id, node))
  return map
})

const childMap = computed(() => {
  const map = new Map<string | null, TaxonomyNode[]>()
  nodes.value.forEach(node => {
    const parent = node.parent || null
    if (!map.has(parent)) map.set(parent, [])
    map.get(parent)!.push(node)
  })
  map.forEach(list => {
    list.sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order
      return a.created_time.localeCompare(b.created_time)
    })
  })
  return map
})

const latestUpdatedNode = computed(() => {
  const sorted = [...nodes.value].sort((a, b) => {
    if (a.updated_time !== b.updated_time) {
      return b.updated_time.localeCompare(a.updated_time)
    }
    return b.created_time.localeCompare(a.created_time)
  })
  return sorted[0] || null
})

const buildNodeChain = (nodeId: string) => {
  const chain: string[] = []
  let current: string | null = nodeId
  const visited = new Set<string>()

  while (current && !visited.has(current)) {
    visited.add(current)
    const node = idMap.value.get(current)
    if (!node) break
    chain.push(node.title)
    current = node.parent
  }

  return chain.reverse().join('-')
}

const latestUpdateSummary = computed(() => {
  const node = latestUpdatedNode.value
  if (!node) {
    return { timeText: '暂无', chainText: '暂无' }
  }

  return {
    timeText: formatDateTime(node.updated_time || node.created_time) || '暂无',
    chainText: buildNodeChain(node._id),
  }
})

const nodesWithChildren = computed(() => {
  const ids = new Set<string>()
  childMap.value.forEach((children, parentId) => {
    if (parentId && children.length > 0) {
      ids.add(parentId)
    }
  })
  return ids
})

const hasChildren = (nodeId: string) => nodesWithChildren.value.has(nodeId)

const isCollapsed = (nodeId: string) => collapsedNodeIds.value.has(nodeId)

const getOrderedChildren = (nodeId: string) => childMap.value.get(nodeId) || []

const expandSingleChildChain = (startNodeId: string, nextCollapsed: Set<string>) => {
  let cursor: string | null = startNodeId
  while (cursor) {
    const children = getOrderedChildren(cursor)
    if (children.length !== 1) break
    const onlyChild = children[0]
    if (!hasChildren(onlyChild._id)) break
    nextCollapsed.delete(onlyChild._id)
    cursor = onlyChild._id
  }
}

const toggleCollapse = (nodeId: string) => {
  if (!hasChildren(nodeId)) return
  const next = new Set(collapsedNodeIds.value)
  if (next.has(nodeId)) {
    next.delete(nodeId)
    expandSingleChildChain(nodeId, next)
  } else {
    next.add(nodeId)
  }
  collapsedNodeIds.value = next
}

const flattened = computed<FlatNode[]>(() => {
  const result: FlatNode[] = []
  const walk = (parent: string | null, depth: number) => {
    const children = childMap.value.get(parent) || []
    children.forEach(child => {
      result.push({ node: child, depth })
      if (!isCollapsed(child._id)) {
        walk(child._id, depth + 1)
      }
    })
  }
  walk(null, 0)
  return result
})

const searchResults = computed(() => {
  const keyword = searchKeyword.value.trim().toLowerCase()
  if (!keyword) return [] as TaxonomyNode[]
  return nodes.value.filter(node => {
    return (
      node.title.toLowerCase().includes(keyword) ||
      (node.description || '').toLowerCase().includes(keyword)
    )
  })
})

const getThumb = (url: string) => {
  return toViewerThumbUrl(url)
}

const getFull = (url: string) => toViewerOriginalUrl(url)

const refresh = async () => {
  loading.value = true
  try {
    // 保存当前的展开/关闭状态
    const prevCollapsedState = new Set(collapsedNodeIds.value)
    
    await taxonomyStore.fetchAll()
    
    if (!hasLoadedCollapseState.value) {
      // 第一次加载：默认关闭；勾选“默认打开”的节点自动展开
      const next = new Set<string>()
      nodesWithChildren.value.forEach(id => {
        const node = idMap.value.get(id)
        if (!node?.defaultOpen) {
          next.add(id)
        }
      })
      collapsedNodeIds.value = next
      hasLoadedCollapseState.value = true
    } else {
      // 后续加载，保留之前的展开状态，只清理那些不再有子节点的节点
      const next = new Set<string>()
      prevCollapsedState.forEach(id => {
        if (nodesWithChildren.value.has(id)) {
          next.add(id)
        }
      })
      collapsedNodeIds.value = next
    }
  } finally {
    loading.value = false
  }
}

const formatCreatedTime = (value: string) => {
  if (!value) return ''
  const date = new Date(value)
  const year = date.getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${year}.${month}.${day}`
}

const expandChainOnly = async (nodeId: string) => {
  const next = new Set<string>()
  nodesWithChildren.value.forEach(id => next.add(id))

  let current: string | null = nodeId
  while (current) {
    next.delete(current)
    current = idMap.value.get(current)?.parent || null
  }

  collapsedNodeIds.value = next
  searchPanelVisible.value = false

  await nextTick()
  const el = document.getElementById(`taxonomy-node-${nodeId}`)
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
}

const openCreate = (parent: string | null = null) => {
  if (!isAdmin.value) return
  modal.show = true
  modal.editingId = ''
  modal.createdTime = ''
  modal.parent = parent
  modal.title = ''
  modal.description = ''
  modal.defaultOpen = false
  modal.images = []
  modal.files = []
}

const openEdit = (node: TaxonomyNode) => {
  if (!isAdmin.value) return
  modal.show = true
  modal.editingId = node._id
  modal.createdTime = node.created_time
  modal.parent = node.parent || null
  modal.title = node.title
  modal.description = node.description
  modal.defaultOpen = !!node.defaultOpen
  modal.images = [...(node.images || [])]
  modal.files = []
}

const closeModal = () => {
  if (modal.saving) return
  modal.show = false
}

const handleSelectFiles = (target: HTMLInputElement) => {
  const list = Array.from(target.files || [])
  if (!list.length) return
  modal.files.push(...list)
  target.value = ''
}

const removeExistingImage = (index: number) => {
  modal.images.splice(index, 1)
}

const removeNewFile = (index: number) => {
  modal.files.splice(index, 1)
}

const truncateDescription = (description: string) => {
  if (!description) return ''
  return description.length > 10 ? `${description.slice(0, 10)}...` : description
}

const openPreview = (node: TaxonomyNode) => {
  preview.show = true
  preview.nodeId = node._id
  preview.title = node.title
  preview.description = node.description || ''
  preview.images = [...(node.images || [])]
  preview.createdTime = node.created_time
  preview.updatedTime = node.updated_time
  preview.position = ''
}

const closePreview = () => {
  preview.show = false
  preview.nodeId = ''
  preview.position = ''
}

const formatDateTime = (value: string) => {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const year = date.getFullYear()
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  const hour = `${date.getHours()}`.padStart(2, '0')
  const minute = `${date.getMinutes()}`.padStart(2, '0')
  return `${year}.${month}.${day} ${hour}:${minute}`
}

const previewNode = computed(() => {
  if (!preview.nodeId) return null
  return idMap.value.get(preview.nodeId) || null
})

const previewCreateChild = () => {
  if (!previewNode.value || !isAdmin.value) return
  const node = previewNode.value
  openCreate(node._id)
  closePreview()
}

const previewEditNode = () => {
  if (!previewNode.value || !isAdmin.value) return
  const node = previewNode.value
  openEdit(node)
  closePreview()
}

const previewRemoveNode = async () => {
  if (!previewNode.value || !isAdmin.value) return
  const node = previewNode.value
  closePreview()
  await removeNode(node)
}

const saveModal = async () => {
  if (!isAdmin.value) return
  const title = modal.title.trim()
  if (!title) {
    toastStore.showToast({ content: '名称不能为空', type: '!' })
    return
  }

  modal.saving = true
  try {
    let nodeId = modal.editingId

    if (!nodeId) {
      const created = await taxonomyStore.create({
        title,
        description: modal.description,
        parent: modal.parent,
        defaultOpen: modal.defaultOpen,
      })
      nodeId = created._id
    }

    let mergedImages = [...modal.images]
    if (modal.files.length) {
      const uploaded = await taxonomyStore.uploadImages(nodeId, modal.files)
      mergedImages = mergedImages.concat(uploaded.map(file => file.url))
    }

    await taxonomyStore.update(nodeId, {
      title,
      description: modal.description,
      images: mergedImages,
      defaultOpen: modal.defaultOpen,
    })

    modal.show = false
    await refresh()
  } finally {
    modal.saving = false
  }
}

const removeNode = async (node: TaxonomyNode) => {
  if (!isAdmin.value) return
  if (!confirm(`确认删除「${node.title}」及其子节点吗？`)) return
  await taxonomyStore.remove(node._id)
  await refresh()
}

const getNodeAncestors = (nodeId: string) => {
  const ancestors = new Set<string>()
  let current = idMap.value.get(nodeId)?.parent || null
  while (current) {
    ancestors.add(current)
    current = idMap.value.get(current)?.parent || null
  }
  return ancestors
}

const onDragStart = (nodeId: string) => {
  if (!isAdmin.value) return
  draggingId.value = nodeId
}

const onDragOver = (event: DragEvent, target: TaxonomyNode) => {
  if (!isAdmin.value) return
  if (!draggingId.value) return
  event.preventDefault()

  const element = event.currentTarget as HTMLElement
  const rect = element.getBoundingClientRect()
  const y = event.clientY - rect.top
  const ratio = y / rect.height
  let position: DropPosition = 'inside'
  if (ratio < 0.25) position = 'before'
  else if (ratio > 0.75) position = 'after'

  dropTarget.value = { id: target._id, position }
}

const findSiblingOrder = (
  parent: string | null,
  targetId: string,
  position: 'before' | 'after',
  draggedId: string
) => {
  const siblings = (childMap.value.get(parent) || []).filter(node => node._id !== draggedId)
  const targetIndex = siblings.findIndex(node => node._id === targetId)
  if (targetIndex === -1) return siblings.length
  return position === 'before' ? targetIndex : targetIndex + 1
}

const onDrop = async (target: TaxonomyNode) => {
  if (!isAdmin.value) return
  if (!draggingId.value || !dropTarget.value) return
  const draggedId = draggingId.value
  const { position } = dropTarget.value

  if (draggedId === target._id) {
    draggingId.value = null
    dropTarget.value = null
    return
  }

  let newParent: string | null = null
  let newOrder = 0

  if (position === 'inside') {
    newParent = target._id
    newOrder = (childMap.value.get(newParent) || []).filter(node => node._id !== draggedId).length
  } else {
    newParent = target.parent || null
    newOrder = findSiblingOrder(newParent, target._id, position, draggedId)
  }

  const draggedAncestors = getNodeAncestors(newParent || '')
  if (newParent === draggedId || draggedAncestors.has(draggedId)) {
    toastStore.showToast({ content: '不能拖拽到自己的子节点内', type: '!' })
    draggingId.value = null
    dropTarget.value = null
    return
  }

  await taxonomyStore.move(draggedId, { parent: newParent, order: newOrder })
  await refresh()

  draggingId.value = null
  dropTarget.value = null
}

const onDragEnd = () => {
  draggingId.value = null
  dropTarget.value = null
}

const onSearchFocus = () => {
  searchPanelVisible.value = true
}

const onSearchBlur = () => {
  setTimeout(() => {
    searchPanelVisible.value = false
  }, 120)
}

onMounted(() => {
  refresh()
})
</script>

<template>
  <List>
    <template v-slot:content>
      <PageHeader>
        <template #left>
          <div class="page-title">Taxonomy</div>
        </template>
        <template #right>
          <Btn v-if="isAdmin" small @click="openCreate(null)">添加根节点</Btn>
        </template>
      </PageHeader>

      <div class="status-card taxonomy-summary-card">
        <div class="summary-line">
          基于
          <Text
            type="link"
            href="https://zh.wikipedia.org/wiki/%E8%A2%AB%E5%AD%90%E6%A4%8D%E7%89%A9APG_IV%E5%88%86%E9%A1%9E%E6%B3%95"
          >APG-IV分类法</Text>，可能略有出入。
        </div>
        <div class="summary-line">
          已发现<strong class="summary-count">64</strong>个目中的<strong class="summary-count">{{ orderNodeCount }}</strong>个，共<strong class="summary-count">{{ leafNodeCount }}</strong>种植物。
        </div>
        <div class="summary-line">
          最近更新：{{ latestUpdateSummary.timeText }} {{ latestUpdateSummary.chainText }}
        </div>
        <div class="search-wrapper">
          <Input
            class="search-input"
            small
            placeholder="搜索节点"
            v-model="searchKeyword"
            @focus="onSearchFocus"
            @blur="onSearchBlur"
          />
          <div
            v-if="searchPanelVisible && searchKeyword.trim()"
            class="search-panel"
          >
            <div
              v-if="searchResults.length"
              class="search-item"
              v-for="node in searchResults"
              :key="node._id"
              @mousedown.prevent="expandChainOnly(node._id)"
            >
              <div class="name">{{ node.title }}</div>
              <div class="desc" v-if="node.description">{{ node.description }}</div>
            </div>
            <div v-else class="search-empty">无结果</div>
          </div>
        </div>
      </div>

      <div v-if="loading" class="status-card">加载中...</div>

      <div v-else-if="!flattened.length" class="empty status-card">
        暂无节点，先新增一个根节点。
      </div>

      <div v-else class="tree">
        <div
          v-for="item in flattened"
          :key="item.node._id"
          :id="`taxonomy-node-${item.node._id}`"
          class="node-row"
          :style="{ paddingLeft: `${item.depth * 1.25}rem` }"
          :draggable="isAdmin"
          @dragstart="onDragStart(item.node._id)"
          @dragover="onDragOver($event, item.node)"
          @drop.prevent="onDrop(item.node)"
          @dragend="onDragEnd"
          :class="{
            'drop-before': dropTarget?.id === item.node._id && dropTarget?.position === 'before',
            'drop-inside': dropTarget?.id === item.node._id && dropTarget?.position === 'inside',
            'drop-after': dropTarget?.id === item.node._id && dropTarget?.position === 'after',
          }"
        >
          <div class="node-main">
            <div class="title-row">
              <div
                class="collapse-toggle"
                :class="{ hidden: !hasChildren(item.node._id) }"
                @click.stop="toggleCollapse(item.node._id)"
              >
                {{ isCollapsed(item.node._id) ? '▸' : '▾' }}
              </div>
              <div class="title" @click.stop="openPreview(item.node)">{{ item.node.title }}</div>
              <div class="extra">
                <div
                  class="description"
                  v-if="item.node.description"
                  :title="item.node.description"
                  @click.stop="openPreview(item.node)"
                >
                  {{ truncateDescription(item.node.description) }}
                </div>
                <div class="inline-thumbs" v-if="item.node.images?.length">
                  <div
                    class="thumb"
                    v-for="img in item.node.images"
                    :style="{ backgroundImage: `url(${getThumb(img)})` }"
                    @click.stop="imageStore.preview(getFull(img))"
                  ></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="modal.show" class="modal-mask" @click.self="closeModal">
        <div class="modal">
          <div class="modal-title">{{ modal.editingId ? '编辑节点' : '新增节点' }}</div>
          <div class="created-time" v-if="modal.createdTime">
            添加时间：{{ formatCreatedTime(modal.createdTime) }}
          </div>
          <div class="form-fields">
            <Input placeholder="名称" v-model="modal.title" />
            <Textarea placeholder="描述" :rows="10" v-model="modal.description"></Textarea>
            <label class="default-open-row">
              <input type="checkbox" v-model="modal.defaultOpen" />
              <span>默认打开</span>
            </label>
          </div>

          <div class="upload-row">
            <FileInput :multiple="true" :change="handleSelectFiles" />
            <div class="tip">支持多图（可选）</div>
          </div>

          <div class="thumbs" v-if="modal.images.length || modal.files.length">
            <div class="thumb existing" v-for="(img, idx) in modal.images" :style="{ backgroundImage: `url(${getThumb(img)})` }">
              <div class="remove" @click.stop="removeExistingImage(idx)">×</div>
            </div>
            <div class="thumb pending" v-for="(file, idx) in modal.files">
              <div class="pending-name">{{ file.name }}</div>
              <div class="remove" @click.stop="removeNewFile(idx)">×</div>
            </div>
          </div>

          <div class="modal-actions">
            <Btn @click="closeModal">取消</Btn>
            <Btn type="primary" :loading="modal.saving" @click="saveModal">保存</Btn>
          </div>
        </div>
      </div>

      <div v-if="preview.show" class="modal-mask" @click.self="closePreview">
        <div class="modal preview-modal">
          <div class="preview-title">{{ preview.title }}</div>
          <div class="created-time" v-if="preview.createdTime || preview.position">
            <div v-if="preview.createdTime">添加时间：{{ formatCreatedTime(preview.createdTime) }}</div>
            <div v-if="preview.updatedTime && preview.updatedTime !== preview.createdTime"> 更新时间：{{ formatCreatedTime(preview.updatedTime) }}</div>
            <div v-if="preview.position"> 首次发现于：{{ preview.position }}</div>
          </div>
          <div class="preview-description">{{ preview.description || '无描述' }}</div>
          <div class="thumbs" v-if="preview.images.length">
            <div
              class="thumb" 
              v-for="img in preview.images"
              :style="{ backgroundImage: `url(${getThumb(img)})` }"
              @click.stop="imageStore.preview(getFull(img))"
            ></div>
          </div>
          <div class="preview-actions" v-if="isAdmin && previewNode">
            <Btn @click.stop="previewCreateChild">添加子节点</Btn>
            <Btn @click.stop="previewEditNode">编辑</Btn>
            <Btn type="danger" @click.stop="previewRemoveNode">删除</Btn>
          </div>
        </div>
      </div>
    </template>
  </List>
</template>

<style lang="less" scoped>
.tree,
.status-card,
.modal,
.search-panel {
  border-radius: 0.5rem;
  background-color: var(--card-bg);
}

.page-title {
  font-weight: 700;
}

.status-card {
  margin-top: 0.5rem;
  padding: 0.5rem;
  text-align: left;
}

.taxonomy-summary-card {
  margin-top: 0;

  .summary-line {
    font-size: 12px;
    color: var(--text-secondary);
    line-height: 1.6;

    & + .summary-line {
      margin-top: 0.25rem;
    }

    .summary-count {
      font-weight: 700;
      color: var(--text);
    }
  }

  .search-wrapper {
    position: relative;
    margin-top: 0.5rem;
    width: 100%;
    max-width: 320px;

    .search-input {
      width: 100%;
    }

    .search-panel {
      position: absolute;
      top: calc(100% + 0.25rem);
      left: 0;
      width: 100%;
      box-sizing: border-box;
      border: 1px solid var(--border-light);
      box-shadow: var(--reply-shadow);
      z-index: 30;
      max-height: 16rem;
      overflow: auto;
      padding: 0.5rem;

      .search-item {
        text-align: left;
        padding: 0.35rem 0.4rem;
        border-radius: 4px;
        cursor: pointer;

        &:hover {
          background: var(--bg);
        }

        .name {
          font-size: 13px;
          font-weight: 600;
        }

        .desc {
          margin-top: 2px;
          font-size: 12px;
          color: var(--text-secondary);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
      }

      .search-empty {
        text-align: left;
        font-size: 12px;
        color: var(--text-secondary);
      }
    }
  }
}

.empty {
  text-align: left;
  color: var(--text-secondary);
}

.tree {
  margin-top: 0.5rem;
  padding: 0.25rem 0.5rem;

  .node-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-top: 0.25rem;
    padding-bottom: 0.25rem;
    border-bottom: 1px solid var(--border-light);

    &:last-child {
      border-bottom: none;
    }

    &.drop-before {
      border-top: 2px solid #1a73e8;
    }
    &.drop-inside {
      background: rgba(26, 115, 232, 0.08);
    }
    &.drop-after {
      border-bottom: 2px solid #1a73e8;
    }

    .node-main {
      flex: 1;
      min-width: 0;
      text-align: left;

      .title-row {
        display: flex;
        align-items: center;
        min-width: 0;

        .collapse-toggle {
          width: 1rem;
          margin-right: 0.2rem;
          text-align: center;
          cursor: pointer;
          user-select: none;

          &.hidden {
            visibility: hidden;
            cursor: default;
          }
        }

        .title {
          font-size: 12px;
          font-weight: 700;
          cursor: pointer;
          flex: 0 0 auto;
        }

        .extra {
          margin-left: 0.4rem;
          display: flex;
          align-items: center;
          min-width: 0;
          flex: 1;

          .description {
            max-width: 8rem;
            font-size: 12px;
            color: var(--text-secondary);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
          }

          .inline-thumbs {
            margin-left: 0.25rem;
            display: flex;
            align-items: center;
            gap: 0.35rem;
            min-width: 0;
            overflow-x: auto;
            padding-bottom: 0.1rem;

            .thumb {
              width: 1.6rem;
              height: 1.6rem;
              border-radius: 4px;
              background-position: center;
              background-size: cover;
              background-repeat: no-repeat;
              border: 1px solid var(--border-light);
              flex: 0 0 auto;
            }
          }
        }
      }
    }

  }
}

.default-open-row {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 13px;
  color: var(--text-secondary);
  user-select: none;

  input {
    margin: 0;
  }
}

.thumbs {
  margin-top: 0.5rem;
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;

  .thumb {
    width: 6rem;
    height: 6rem;
    border-radius: 6px;
    position: relative;
    background-position: center;
    background-size: cover;
    background-repeat: no-repeat;
    border: 1px solid var(--border-light);

    &.pending {
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--bg);
      padding: 0.25rem;
      box-sizing: border-box;
      text-align: center;

      .pending-name {
        font-size: 10px;
        line-height: 1.2;
        overflow: hidden;
      }
    }

    .remove {
      position: absolute;
      top: -0.35rem;
      right: -0.35rem;
      width: 1rem;
      height: 1rem;
      line-height: 1rem;
      border-radius: 999px;
      background: #e53935;
      color: #fff;
      font-size: 12px;
      text-align: center;
      cursor: pointer;
      user-select: none;
    }
  }
}

.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 140;

  .modal {
    width: min(42rem, calc(100vw - 1rem));
    margin: 0.5rem;
    padding: 0.5rem;

    .modal-title {
      text-align: left;
      font-size: 18px;
      font-weight: 700;
      margin-bottom: 0.75rem;
    }

    .created-time {
      text-align: left;
      font-size: 12px;
      color: var(--text-secondary);
      margin-bottom: 0.5rem;
    }

    .form-fields {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      margin-top: 0.5rem;
    }

    .upload-row {
      margin-top: 0.75rem;
      display: flex;
      align-items: center;
      .tip {
        margin-left: 0.75rem;
        font-size: 12px;
        color: var(--text-secondary);
      }
    }

    .modal-actions {
      margin-top: 0.75rem;
      display: flex;
      justify-content: flex-end;
      > .button:not(:last-child) {
        margin-right: 0.5rem;
      }
    }

    &.preview-modal {
      max-height: 80vh;
      overflow-y: auto;

      padding: 0.5rem;

      .preview-title {
        margin-bottom: 8px;
        text-align: left;
        font-size: 14px;
        font-weight: 700;
      }

      .preview-description {
        margin-top: 0.4rem;
        padding: 0.5rem 0;
        max-height: 320px;
        overflow: auto;
        text-align: left;
        font-size: 13px;
        color: var(--text-secondary);
        white-space: pre-line;
        line-height: 1.6;
      }

      .preview-actions {
        margin-top: 0.75rem;
        display: flex;
        justify-content: flex-end;

        > .button:not(:last-child) {
          margin-right: 0.5rem;
        }
      }
    }
  }
}
</style>
