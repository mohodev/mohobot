<script setup lang="ts">
import { ConfirmDialog, ToastHost } from '@/ui';
</script>

<template>
  <RouterView />
  <ToastHost />
  <ConfirmDialog />
</template>
