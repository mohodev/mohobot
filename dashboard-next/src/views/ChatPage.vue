<script setup lang="ts">
import ChatView from './chat/ChatView.vue';

defineProps<{ conversationId?: string }>();
</script>

<template>
  <ChatView mode="chat" :conversation-id="conversationId" />
</template>
