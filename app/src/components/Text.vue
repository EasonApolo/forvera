<script setup lang="ts">
withDefaults(
  defineProps<{
    type?: 'default' | 'secondary' | 'muted' | 'link' | 'primary' | 'danger' | 'empty'
    href?: string
    target?: string
    rel?: string
  }>(),
  {
    type: 'default',
    target: '_blank',
    rel: 'noreferrer',
  },
)
</script>

<template>
  <a
    v-if="type === 'link' || href"
    class="text"
    :class="`text--${type}`"
    :href="href"
    :target="target"
    :rel="rel"
  >
    <slot></slot>
  </a>
  <span v-else class="text" :class="`text--${type}`">
    <slot></slot>
  </span>
</template>

<style scoped lang="less">
.text {
  color: var(--text);

  &--secondary {
    color: var(--text-secondary);
  }

  &--muted {
    color: var(--text-muted);
  }

  &--primary {
    color: var(--primary-color);
  }

  &--danger {
    color: #ff4d4f;
  }

  &--empty {
    display: block;
    text-align: left;
    font-size: 12px;
    line-height: 1.5;
    padding: 0.25rem 0.1rem;
    color: var(--text-muted);
  }

  &--link {
    color: #1677ff;
    cursor: pointer;
    transition: color 0.2s ease, opacity 0.2s ease;

    &:hover {
      text-decoration: underline;
    }
  }
}

:global(:root.dark) .text--link {
  color: #58a6ff;

  &:hover {
    color: #79c0ff;
  }
}
</style>
