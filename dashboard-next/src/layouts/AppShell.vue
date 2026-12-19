<script setup lang="ts">
import AppBar from './AppBar.vue';
import Sidebar from './Sidebar.vue';
</script>

<template>
  <div class="moa-shell">
    <AppBar />
    <div class="moa-shell-body">
      <Sidebar />
      <main class="moa-shell-main">
        <RouterView />
      </main>
    </div>
  </div>
</template>

<style scoped>
.moa-shell {
  display: flex; flex-direction: column;
  height: 100dvh;
  background: var(--moa-color-surface);
}
.moa-shell-body {
  display: flex; flex: 1; min-height: 0;
}
.moa-shell-main {
  flex: 1; min-width: 0;
  overflow-y: auto;
  padding: var(--moa-space-6);
}
@media (max-width: 640px) {
  .moa-shell-main { padding: var(--moa-space-4); }
}
</style>
