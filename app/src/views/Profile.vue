<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref } from 'vue'
import List from '../components/layout/List.vue'
import HorizontalScroll from '../components/layout/HorizontalScroll.vue'
import Card from '../components/Card.vue'
import CircleBtn from '../components/CircleBtn.vue'
import GreyText from '../components/GreyText.vue'
import { useUserStore } from '../store/user'
import Btn from '../components/Btn.vue'
import Badge from '../components/Badge.vue'
import { useMainStore } from '../store/main'
import { usePostStore } from '../store/post'
import { formatDate } from '../utils/common'
import { useWriteStore } from '../store/write'
import { useToastStore } from '../store/toast'
import { useThemeStore } from '../store/theme'
import Modal from '../components/Modal.vue'
import Input from '../components/Input.vue'
import type { AiProviderType } from 'shared/types/ai'

const [userStore, mainStore, postStore, writeStore, toastStore] = [
  useUserStore(),
  useMainStore(),
  usePostStore(),
  useWriteStore(),
  useToastStore(),
]
const themeStore = useThemeStore()
const { isDark, mode } = storeToRefs(themeStore)
const { userInfo } = storeToRefs(userStore)
const { myPosts } = storeToRefs(postStore)
const groupedPosts = computed(() => {
  const byYear = new Map<string, typeof myPosts.value>()
  for (const post of myPosts.value) {
    const date = new Date(post.created_time)
    const year = Number.isNaN(date.getTime()) ? '' : `${date.getFullYear()}`
    if (!year) continue
    const list = byYear.get(year)
    if (list) list.push(post)
    else byYear.set(year, [post])
  }
  return [...byYear.keys()]
    .sort((a, b) => Number(b) - Number(a))
    .map(name => ({ name, posts: byYear.get(name) || [] }))
})
const isAdmin = computed(() => userInfo.value.role === 3)
const currentUserId = computed(() => `${(userInfo.value as any)._id || ''}`)

onMounted(async () => {
  await userStore.getUserInfo()
  postStore.fetchMyPosts()
})

const logout = async () => {
  userStore.logout()
  toastStore.showToast({ content: '已登出～', type: 'OK' })
  mainStore.router.push({ name: 'login', query: { redirect: '/profile' } })
}
const loading = ref({ write: false })

// 前往各个路由
const goWrite = (postId: string) => {
  mainStore.router.push({ name: 'write', params: { postId } })
}
const create = async () => {
  loading.value.write = true
  await writeStore.init()
  loading.value.write = false
  goWrite(writeStore.postId)
}
const edit = async (postId: string) => {
  goWrite(postId)
}
const goCategory = () => {
  mainStore.router.push({ name: 'category' })
}

const goUserManage = () => {
  mainStore.router.push({ name: 'userManage' })
}

const goBackupManage = () => {
  mainStore.router.push({ name: 'backupManage' })
}

const getPostAuthorTag = (post: any) => {
  if (!isAdmin.value) return ''
  const author = post?.author
  const authorId = typeof author === 'string' ? author : author?._id
  if (`${authorId || ''}` === currentUserId.value) {
    return ''
  }
  const username = typeof author === 'object' ? author?.username : ''
  return username || '未知用户'
}

const themeIcon = computed(() => {
  if (mode.value === 'system') return '💻'
  return isDark.value ? '🌙' : '☀️'
})

const themeModeText = computed(() => {
  if (mode.value === 'system') return '跟随设备'
  return isDark.value ? '暗黑模式' : '浅色模式'
})

// AI 配置弹窗
const showConfig = ref(false)
const configLoading = ref(false)
const configForm = ref<{ geminiKey: string; provider: AiProviderType }>({
  geminiKey: '',
  provider: 'gemini',
})
const providerOptions: { label: string; value: AiProviderType }[] = [
  { label: 'AGY CLI (本地代理 7890)', value: 'agy' },
  { label: 'Gemini API', value: 'gemini' },
  { label: 'DeepSeek API', value: 'deepseek' },
]

const openConfig = async () => {
  showConfig.value = true
  const aiSetting = await userStore.getAiSetting()
  configForm.value.geminiKey = aiSetting.geminiKey || ''
  configForm.value.provider = aiSetting.provider || 'gemini'
}

const saveConfig = async () => {
  configLoading.value = true
  try {
    await userStore.setAiSetting({
      geminiKey: configForm.value.geminiKey.trim(),
      provider: configForm.value.provider,
    })
    toastStore.showToast({ content: '已保存～', type: 'OK' })
    showConfig.value = false
  } catch {
    toastStore.showToast({ content: '保存失败', type: 'ERR' })
  } finally {
    configLoading.value = false
  }
}
</script>

<template>
  <List>
    <template v-slot:content>
      <Card class="item user-info-bar">
        <div class="user-name-row">
          <div>{{ userInfo.username }}</div>
          <Badge v-if="isAdmin" size="medium" color="var(--primary-color)" text-color="#fff">管理员</Badge>
        </div>
        <div class="user-actions">
          <CircleBtn
            :size="24"
            :font-size="12"
            :mobile-size="28"
            :mobile-font-size="14"
            aria-label="切换主题模式"
            :title="`主题：${themeModeText}（点击循环）`"
            @click="themeStore.cycleMode()"
          >
            {{ themeIcon }}
          </CircleBtn>
          <Btn @click="logout">登出</Btn>
        </div>
      </Card>
      <div class="card-group">
        <GreyText>导航</GreyText>
        <Card class="item card-group">
          <HorizontalScroll>
            <Btn @click="create" :loading="loading.write">写文章</Btn>
            <span v-if="isAdmin" class="nav-divider"></span>
            <Btn @click="goCategory">分类管理</Btn>
            <Btn v-if="isAdmin" @click="goUserManage">用户管理</Btn>
            <Btn v-if="isAdmin" @click="goBackupManage">备份管理</Btn>
            <span class="nav-divider"></span>
            <Btn @click="openConfig">配置</Btn>
          </HorizontalScroll>
        </Card>
      </div>
      <div class="my-posts">
        <GreyText>文章列表</GreyText>
        <div v-for="group in groupedPosts" :key="group.name" class="year-group">
          <GreyText>{{ group.name }}</GreyText>
          <Card
            class="item post"
            v-for="post in group.posts"
            :key="post._id"
            :class="{ hidden: post.status !== 1 }"
          >
            <div class="post-info">
              <div class="title-line">
                <span class="title">{{ post.title }}</span>
                <span class="author-tag" v-if="getPostAuthorTag(post)">by {{ getPostAuthorTag(post) }}</span>
                <div class="meta-inline">
                  <span class="desc">{{ formatDate(post.updated_time) }}</span>
                  <span class="desc">{{ formatDate(post.created_time) }}</span>
                </div>
                <span v-if="post.status !== 1" class="status">隐藏</span>
              </div>
            </div>
            <div class="post-actions">
              <Btn @click="edit(post._id)">修改</Btn>
            </div>
          </Card>
        </div>
      </div>
    </template>
  </List>

  <Modal
    v-model:show="showConfig"
    title="配置"
    confirm-text="保存"
    :confirm-loading="configLoading"
    @confirm="saveConfig"
  >
    <div class="config-item">
      <div class="label">AI 模型 / Provider</div>
      <select v-model="configForm.provider" class="config-select">
        <option
          v-for="item in providerOptions"
          :key="item.value"
          :value="item.value"
        >
          {{ item.label }}
        </option>
      </select>
    </div>
    <div class="config-item">
      <div class="label">Gemini Key</div>
      <Input v-model="configForm.geminiKey" placeholder="请输入 Gemini API Key" :password="true" />
    </div>
  </Modal>
</template>

<style lang="less" scoped>
.item {
  &:not(:first-child) {
    margin-top: 0.5rem;
  }
}

.user-info-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;

  .user-name-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }

  .user-actions {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
}

.my-posts {
  .post {
    display: flex;
    align-items: center;
    justify-content: space-between;

    .post-info {
      display: flex;
      align-items: center;
      min-width: 0;
      flex: 1;

      .title-line {
        display: flex;
        align-items: center;
        width: 100%;
        min-width: 0;
      }

      .title {
        width: 8rem;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        text-align: left;
        flex: 0 0 auto;
      }

      .meta-inline {
        margin-left: .5rem;
        display: flex;
        flex-direction: column;
        justify-content: flex-start;
        gap: 0.2rem;
        flex: 0 0 auto;
      }

      .desc {
        font-size: 12px;
        color: var(--text-secondary);
      }

      .author-tag {
        margin-left: 0.5rem;
        font-size: 12px;
        color: var(--text-muted);
      }

      .status {
        margin-left: .5rem;
        font-size: 12px;
        color: var(--text-secondary);
      }
    }
  }

  .hidden {
    background-color: rgba(127, 127, 127, 0.12);
  }
}

.config-item {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  text-align: left;

  & + .config-item {
    margin-top: 0.85rem;
  }

  .label {
    font-size: 13px;
    color: var(--text-secondary);
  }

  .config-select {
    width: 100%;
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
  }
}

.nav-divider {
  flex: 0 0 auto;
  align-self: stretch;
  width: 1px;
  min-height: 1.4rem;
  background: var(--border-light);
}
</style>
