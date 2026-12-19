<script setup lang="ts">
defineProps<{ title: string; subtitle?: string }>();
</script>

<template>
  <div>
    <div class="p7-head">
      <h1 class="p7-title">{{ title }}</h1>
      <slot name="extra" />
      <span class="p7-spacer" />
      <slot name="actions" />
    </div>
    <p v-if="subtitle" class="p7-subtitle" style="margin-top: var(--moa-space-2)">
      {{ subtitle }}
    </p>
  </div>
</template>
