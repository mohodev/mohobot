<script setup lang="ts">
import PluginViewFrame from "@/components/plugins/PluginViewFrame.vue";

// Route wrapper for sidebar plugin pages (/plugin-view/:pluginId/:viewName).
// PluginViewFrame (default target "plugin_page") loads the plugin detail and
// the view entry (GET /api/v1/plugins/view) and iframes its content_path;
// missing/disabled plugins surface as its inline error state, not a blank page.
defineProps<{
  pluginId: string;
  viewName: string;
}>();
</script>

<template>
  <div class="plugin-view-route">
    <PluginViewFrame
      :key="`${pluginId}/${viewName}`"
      :plugin-id="pluginId"
      :view-name="viewName"
    />
  </div>
</template>

<style scoped>
.plugin-view-route {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
</style>
