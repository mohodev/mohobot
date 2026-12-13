<script setup>
import { computed, onMounted } from "vue";

const props = defineProps({
  state: {
    type: Object,
    required: true,
  },
});

const {
  tm,
  pluginMarketData,
  marketState,
  refreshingMarket,
  filteredMarketPlugins,
  marketSearch,
  refreshPluginMarket,
  handleInstallPlugin,
  openInstallDialog,
} = props.state;

const marketPlugins = computed(() =>
  Array.isArray(filteredMarketPlugins.value)
    ? filteredMarketPlugins.value
    : pluginMarketData.value,
);

const pluginAuthor = (plugin) => {
  const author = plugin?.author;
  if (Array.isArray(author)) return author.join(", ");
  if (author && typeof author === "object") return author.name || "";
  return typeof author === "string" ? author : "";
};

onMounted(() => {
  if (!marketState.loaded && !marketState.loading) {
    void refreshPluginMarket();
  }
});
</script>

<template>
  <div class="market-tab">
    <div class="d-flex align-center flex-wrap ga-3 mb-4">
      <v-text-field
        v-model="marketSearch"
        density="compact"
        :label="tm('search.placeholder')"
        prepend-inner-icon="mdi-magnify"
        clearable
        variant="solo-filled"
        flat
        hide-details
        single-line
        class="market-search-field"
        :disabled="pluginMarketData.length === 0"
      />
      <v-btn
        variant="tonal"
        prepend-icon="mdi-refresh"
        :loading="refreshingMarket || marketState.loading"
        @click="refreshPluginMarket"
      >
        {{ tm("buttons.refresh") }}
      </v-btn>
    </div>

    <div v-if="marketState.loading && !marketState.loaded" class="py-8">
      <v-progress-linear indeterminate color="primary" />
    </div>

    <v-alert
      v-else-if="marketState.error"
      type="error"
      variant="tonal"
      class="mb-4"
    >
      <div class="font-weight-bold">{{ tm("market.loadFailed") }}</div>
      <div>{{ marketState.error }}</div>
      <template #append>
        <v-btn variant="text" @click="refreshPluginMarket">
          {{ tm("buttons.refresh") }}
        </v-btn>
      </template>
    </v-alert>

    <!-- Honest empty state: the backend market catalogue is a real empty
         set (no MohoBot market/index; AstrBot market plugins are Python
         and cannot run here). Show the backend's own reason verbatim and
         point at the install paths that do work. -->
    <v-card
      v-else-if="marketState.loaded && pluginMarketData.length === 0"
      variant="tonal"
      class="market-empty pa-8 text-center"
    >
      <v-icon icon="mdi-store-off-outline" size="56" class="mb-4" />
      <div class="text-h5 font-weight-bold mb-2">
        {{ tm("market.emptyTitle") }}
      </div>
      <p v-if="marketState.message" class="market-empty__reason">
        {{ marketState.message }}
      </p>
      <p class="text-medium-emphasis">{{ tm("market.emptyHint") }}</p>
      <div class="d-flex justify-center flex-wrap ga-3 mt-4">
        <v-btn
          color="primary"
          variant="tonal"
          prepend-icon="mdi-link-variant"
          @click="openInstallDialog('url')"
        >
          {{ tm("dialogs.install.fromUrl") }}
        </v-btn>
        <v-btn
          variant="tonal"
          prepend-icon="mdi-upload"
          @click="openInstallDialog('file')"
        >
          {{ tm("dialogs.install.fromFile") }}
        </v-btn>
      </div>
    </v-card>

    <v-row v-else>
      <v-col
        v-for="plugin in marketPlugins"
        :key="plugin.market_plugin_id || plugin.repo || plugin.name"
        cols="12"
        sm="6"
        lg="4"
      >
        <v-card variant="outlined" class="market-plugin-card pa-4">
          <div class="d-flex align-start ga-3">
            <img
              v-if="plugin.logo"
              :src="plugin.logo"
              :alt="plugin.name"
              class="market-plugin-card__logo"
            />
            <div class="market-plugin-card__meta">
              <div class="font-weight-bold">
                {{ plugin.display_name || plugin.name }}
              </div>
              <div class="text-caption text-medium-emphasis">
                <span v-if="pluginAuthor(plugin)">{{ pluginAuthor(plugin) }}</span>
                <span v-if="plugin.version"> · v{{ plugin.version }}</span>
              </div>
            </div>
          </div>
          <p class="text-body-2 text-medium-emphasis mt-3">
            {{ plugin.desc || plugin.description || "" }}
          </p>
          <div class="d-flex justify-end mt-2">
            <v-btn
              v-if="plugin.installed"
              variant="text"
              disabled
            >
              {{ tm("titles.installedAstrBotPlugins") }}
            </v-btn>
            <v-btn
              v-else
              color="primary"
              variant="tonal"
              prepend-icon="mdi-download"
              @click="handleInstallPlugin(plugin)"
            >
              {{ tm("buttons.install") }}
            </v-btn>
          </div>
        </v-card>
      </v-col>
    </v-row>
  </div>
</template>

<style scoped>
.market-search-field {
  flex: 0 1 340px;
  min-width: 220px;
}

.market-empty__reason {
  margin-inline: auto;
  max-width: 720px;
  overflow-wrap: anywhere;
}

.market-plugin-card {
  height: 100%;
}

.market-plugin-card__logo {
  border-radius: 12px;
  height: 48px;
  object-fit: cover;
  width: 48px;
}

.market-plugin-card__meta {
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
