<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { reactive, ref, computed, onMounted, watch } from 'vue'
import Btn from '../components/Btn.vue'
import List from '../components/layout/List.vue'
import Card from '../components/Card.vue'
import { useMainStore } from '../store/main'
import { useMessageStore } from '../store/message'
import { useUserStore } from '../store/user'
import { readFile } from '../utils/common'
import { request } from '../utils/request'
import FileInput from '../components/FileInput.vue'
import DraggableGallery from '../components/DraggableGallery.vue'
import Textarea from '../components/Textarea.vue'
import { getUrlFromFD } from '../store/write'
import { useToastStore } from '../store/toast'
import { useImageStore } from '../store/image'

const props = withDefaults(defineProps<{ msg?: string; floating?: boolean }>(), {
  floating: false,
})
const emit = defineEmits<{
  (e: 'close'): void
  (e: 'sent'): void
}>()

const [messageStore, userStore, toastStore, mainStore, imageStore] = [
  useMessageStore(),
  useUserStore(),
  useToastStore(),
  useMainStore(),
  useImageStore(),
]
const { messageInput, messageWrapper } = storeToRefs(messageStore)
const { isLogin } = storeToRefs(userStore)

// edit mode
const isEditing = computed(() => !!messageWrapper.value.editTarget)
const canToggleHide = computed(() => {
  const target = messageWrapper.value.editTarget
  return !!target && target.level === 0
})
const hideActive = ref(false)
watch(
  () => messageWrapper.value.editTarget?._id,
  () => {
    hideActive.value = messageWrapper.value.editTarget?.status === 0
  },
  { immediate: true },
)
const toggleHide = () => {
  hideActive.value = !hideActive.value
}
const editPreviewImages = computed(() =>
  (messageWrapper.value.editTarget?.files || []).map(f => f.thumb)
)
const clickEditImage = (index: number) => {
  const target = messageWrapper.value.editTarget
  if (!target) return
  imageStore.preview(target.files[index].url)
}

// file input
const allSelectedImages: Array<SelectedImage> = reactive([])
const displayImages = computed(() => allSelectedImages.map(s => s.blob))
const fileInputChange = async (fileInput: HTMLInputElement) => {
  const files = fileInput!.files
  if (files?.length) {
    const fileArr = Array.from(files)
    const selected = await Promise.all(fileArr.map(readFile))
    allSelectedImages.push(...selected)
    messageStore.messageInput.files = allSelectedImages.map(obj => obj.file)
  }
}
const onDrag = (newIndex: number, oldIndex: number) => {
  const tmp = allSelectedImages.splice(oldIndex, 1)[0]
  allSelectedImages.splice(newIndex, 0, tmp)
  messageStore.messageInput.files = allSelectedImages.map(obj => obj.file)
}
const onRemove = (removeIndex: number) => {
  allSelectedImages.splice(removeIndex, 1)
  messageStore.messageInput.files = allSelectedImages.map(obj => obj.file)
}

// 弹层（Modal v-if）每次打开都会重新挂载：从 store 恢复当前上下文草稿里的图片；
// 独立页则先重置为根发言上下文（避免带入上次回复的 parent）
onMounted(async () => {
  if (!props.floating) {
    messageStore.startNewMessage()
  }
  const files = messageInput.value.files
  if (files.length) {
    const restored = await Promise.all(files.map(readFile))
    allSelectedImages.push(...restored)
  }
})

const closePanel = () => {
  // 关闭不清空：存为草稿，重新打开（同一上下文）可恢复
  messageStore.saveMessageDraft()
  if (props.floating) {
    emit('close')
    return
  }
  mainStore.router.go(-1)
}

// send message
const sendBtnContent = computed(() => (isEditing.value ? '保存' : '发送'))
const send = async () => {
  if (!messageInput.value.content.length) {
    toastStore.showToast({ content: '内容不能为空', type: 'ERR' })
    return
  }
  if (isEditing.value) {
    const target = messageWrapper.value.editTarget!
    loading.value.send = true
    try {
      const status = canToggleHide.value ? (hideActive.value ? 0 : 1) : undefined
      const res = await messageStore.updateMessageContent(
        target._id,
        messageInput.value.content,
        status,
      )
      if (!res) {
        toastStore.showToast({ content: '编辑失败，看看控制台', type: 'ERR' })
        return
      }
      toastStore.showToast({ content: '编辑成功～', type: 'OK' })
      messageStore.discardMessageDraft()
      messageStore.clearMessageInput()
      if (props.floating) {
        emit('sent')
        emit('close')
      } else {
        mainStore.router.go(-1)
      }
    } finally {
      loading.value.send = false
    }
    return
  }
  if (messageInput.value.content.length < 4) {
    toastStore.showToast({
      content: `内容少于${messageInput.value.content.length}个字也不行`,
      type: 'ERR',
    })
    return
  }
  loading.value.send = true
  const t1 = Date.now()
  try {
    const res = await messageStore.addMessage()
    if (!res) {
      // 发送失败保留输入，等用户重试或手动关闭（关闭时存草稿）
      let errContent = '发送失败，看看控制台'
      if (Date.now() - t1 > 3000) {
        errContent =
          '发送失败，好像等了很久，可能是后端超时或nginx超时或网不行或cloudflare不行'
      }
      toastStore.showToast({ content: errContent, type: 'ERR' })
      return
    }
    toastStore.showToast({ content: `发送成功～`, type: 'OK' })
    messageStore.discardMessageDraft()
    messageStore.clearMessageInput()
    if (props.floating) {
      emit('sent')
      emit('close')
    } else {
      mainStore.router.go(-1)
    }
  } finally {
    loading.value.send = false
  }
}

// anonymous
const toggleAnonymous = () => {
  if (!isLogin.value) return
  messageStore.$patch({
    messageWrapper: {
      anonymous: !messageWrapper.value.anonymous,
    },
  })
}

const loading = ref({ send: false })
</script>

<template>
  <div v-if="props.floating" class="floating-content">
    <div class="input-wrapper">
      <div class="content">
        <div class="tips">
          <template v-if="isEditing">
            - 编辑模式中，仅可修改文字{{ canToggleHide ? '和隐藏状态' : '' }}，图片不可编辑。<br />
          </template>
          <template v-else>
            - {{ userStore.isLogin ? '' : '当前未登录，登录后' }}可以{{
              messageWrapper.replyToUsername ? '' : '附带最多3张图片和'
            }}切换身份。<br />
            - 关闭后内容会保留为草稿，刷新页面才会清空。<br />
            - 正在以{{
              messageWrapper.anonymous ? '随机' : userStore.userInfo.username
            }}身份{{
              messageWrapper.replyToUsername
                ? `回复${messageWrapper.replyToUsername}`
                : '发言'
            }}。<br />
          </template>
        </div>
        <Textarea
          class="input text-input"
          v-model="messageInput.content"
          :rows="10"
          autofocus
        />
        <DraggableGallery
          v-if="isEditing && editPreviewImages.length"
          :images="editPreviewImages"
          class="gallery"
          :is-draggable="false"
          :onClick="clickEditImage"
        ></DraggableGallery>
        <DraggableGallery
          v-if="!isEditing && !messageWrapper.anonymous && displayImages?.length"
          :images="displayImages"
          class="gallery"
          :is-draggable="true"
          :onDrag="onDrag"
          :onRemove="onRemove"
        ></DraggableGallery>
        <div class="actions">
          <Btn class="action" @click="closePanel">取消</Btn>
          <Btn class="action send" type="primary" @click="send" :loading="loading.send">{{
            sendBtnContent
          }}</Btn>
          <div class="right">
            <Btn
              v-if="canToggleHide"
              :type="hideActive ? 'primary' : undefined"
              @click="toggleHide"
            >隐藏</Btn>
            <FileInput
              v-if="
                !isEditing &&
                !messageWrapper.anonymous && !messageWrapper.replyToUsername
              "
              :change="fileInputChange"
              :multiple="true"
            ></FileInput>
            <Btn
              v-if="!isEditing"
              class="action"
              @click="toggleAnonymous"
              :type="messageWrapper.anonymous ? 'primary' : undefined"
              >{{ messageWrapper.anonymous ? '匿名中' : '启用匿名' }}</Btn
            >
          </div>
        </div>
      </div>
      <div class="icon"></div>
    </div>
  </div>
  <List v-else>
    <template #content>
      <div class="input-wrapper">
        <div class="content">
          <div class="tips">
            <template v-if="isEditing">
              - 编辑模式中，仅可修改文字{{ canToggleHide ? '和隐藏状态' : '' }}，图片不可编辑。<br />
            </template>
            <template v-else>
              - {{ userStore.isLogin ? '' : '当前未登录，登录后' }}可以{{
                messageWrapper.replyToUsername ? '' : '附带最多3张图片和'
              }}切换身份。<br />
              - 关闭后内容会保留为草稿，刷新页面才会清空。<br />
              - 正在以{{
                messageWrapper.anonymous ? '随机' : userStore.userInfo.username
              }}身份{{
                messageWrapper.replyToUsername
                  ? `回复${messageWrapper.replyToUsername}`
                  : '发言'
              }}。<br />
            </template>
          </div>
          <Textarea
            class="input text-input"
            v-model="messageInput.content"
            :rows="10"
            autofocus
          />
          <DraggableGallery
            v-if="isEditing && editPreviewImages.length"
            :images="editPreviewImages"
            class="gallery"
            :is-draggable="false"
            :onClick="clickEditImage"
          ></DraggableGallery>
          <DraggableGallery
            v-if="!isEditing && !messageWrapper.anonymous && displayImages?.length"
            :images="displayImages"
            class="gallery"
            :is-draggable="true"
            :onDrag="onDrag"
            :onRemove="onRemove"
          ></DraggableGallery>
          <div class="actions">
            <Btn class="action send" type="primary" @click="send" :loading="loading.send">{{
              sendBtnContent
            }}</Btn>
            <div class="right">
              <FileInput
                v-if="
                  !isEditing &&
                  !messageWrapper.anonymous && !messageWrapper.replyToUsername
                "
                :change="fileInputChange"
                :multiple="true"
              ></FileInput>
              <Btn
                v-if="!isEditing"
                class="action"
                @click="toggleAnonymous"
                :type="messageWrapper.anonymous ? 'primary' : undefined"
                >{{ messageWrapper.anonymous ? '匿名中' : '启用匿名' }}</Btn
              >
            </div>
          </div>
        </div>
        <div class="icon"></div>
      </div>
    </template>
  </List>
</template>

<style lang="less" scoped>

.input-wrapper {
  .actions {
    display: flex;
    margin: .5rem auto 0;
    align-items: center;
    justify-content: space-between;
    column-gap: 0.5rem;

    .send {
      flex: 0 0 auto;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .right {
      margin-left: auto;
      display: flex;
      align-items: center;
      column-gap: 0.75rem;
    }
  }

  .gallery {
    margin-top: 1rem;
  }

  .content {
    transition: 0.05s ease-out;

    .tips {
      margin-bottom: 8px;
      text-align: left;
      line-height: 1.65;
    }
  }
}
</style>
