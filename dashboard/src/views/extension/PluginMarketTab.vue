<script setup>
const props = defineProps({
  state: {
    type: Object,
    required: true,
  },
});

const { tm, openInstallDialog } = props.state;
</script>

<template>
  <div class="market-tab">
    <!-- AstrBot's plugin market ships Python plugins; MohoBot runs Node
         plugins, so those packages cannot be installed or run here.
         This tab says so plainly instead of presenting a catalogue
         that pretends to be installable (or an empty list implying
         stock may arrive later), and points at the install paths
         that do work: Node plugin ZIP upload and GitHub/URL/git. -->
    <v-card variant="tonal" class="market-incompatible pa-8 text-center">
      <v-icon icon="mdi-store-off-outline" size="56" class="mb-4" />
      <div class="text-h5 font-weight-bold mb-2">
        {{ tm("market.incompatibleTitle") }}
      </div>
      <p class="market-incompatible__body">
        {{ tm("market.incompatibleBody") }}
      </p>
      <p class="text-medium-emphasis">{{ tm("market.incompatibleHint") }}</p>
      <div class="d-flex justify-center flex-wrap ga-3 mt-4">
        <v-btn
          color="primary"
          variant="tonal"
          prepend-icon="mdi-upload"
          @click="openInstallDialog('file')"
        >
          {{ tm("dialogs.install.fromFile") }}
        </v-btn>
        <v-btn
          variant="tonal"
          prepend-icon="mdi-link-variant"
          @click="openInstallDialog('url')"
        >
          {{ tm("dialogs.install.fromUrl") }}
        </v-btn>
      </div>
    </v-card>
  </div>
</template>

<style scoped>
.market-incompatible__body {
  margin-inline: auto;
  max-width: 720px;
  overflow-wrap: anywhere;
}
</style>
