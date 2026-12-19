<script setup lang="ts">
// Standalone chat box: same chat page without the app shell.
import ChatView from './chat/ChatView.vue';

defineProps<{ conversationId?: string }>();
</script>

<template>
  <ChatView mode="chatbox" :conversation-id="conversationId" />
</template>
