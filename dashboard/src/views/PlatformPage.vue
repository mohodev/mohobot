<template>
  <div class="platform-page">
    <v-container fluid class="pa-0">
      <div class="platform-content">
        <div class="platform-workbench">
          <aside class="platform-workbench__sidebar">
            <div class="bot-list-panel">
              <div class="bot-list-panel__head">
                <h3 class="bot-list-panel__title">平台</h3>
                <div class="d-flex ga-1">
                  <v-btn
                    size="small"
                    variant="text"
                    rounded="xl"
                    @click="openCreate"
                  >
                    新增平台
                  </v-btn>
                  <v-btn
                    color="primary"
                    prepend-icon="mdi-refresh"
                    size="small"
                    variant="text"
                    rounded="xl"
                    :loading="loading"
                    @click="load()"
                  >
                    刷新
                  </v-btn>
                </div>
                <v-progress-linear
                  v-if="loading"
                  class="bot-list-panel__progress"
                  color="primary"
                  height="2"
                  indeterminate
                />
              </div>

              <div v-if="bots.length" class="bot-list-panel__mobile-controls">
                <v-select
                  v-model="selectedBotId"
                  :items="botOptions"
                  item-title="title"
                  item-value="value"
                  density="compact"
                  variant="solo-filled"
                  flat
                  hide-details
                  placeholder="选择平台"
                >
                  <template #selection="{ item }">
                    <div class="bot-mobile-selection">
                      <img
                        :src="getBotIcon(item.raw.bot)"
                        class="bot-list-icon bot-list-icon--mobile"
                        alt="bot logo"
                      />
                      <span>{{ item.raw.title }}</span>
                    </div>
                  </template>
                  <template #item="{ props: itemProps, item }">
                    <v-list-item
                      v-bind="itemProps"
                      :subtitle="item.raw.subtitle"
                    >
                      <template #prepend>
                        <img
                          :src="getBotIcon(item.raw.bot)"
                          class="bot-list-icon bot-list-icon--mobile me-2"
                          alt="bot logo"
                        />
                      </template>
                    </v-list-item>
                  </template>
                </v-select>
              </div>

              <div v-if="bots.length" class="bot-list">
                <div
                  v-for="bot in bots"
                  :key="bot.id"
                  class="bot-list-item"
                  :class="{
                    'bot-list-item--active': selectedBotId === bot.id,
                  }"
                >
                  <button
                    type="button"
                    class="bot-list-item__main"
                    @click="selectedBotId = bot.id"
                  >
                    <img
                      :src="getBotIcon(bot)"
                      class="bot-list-icon"
                      alt="bot logo"
                    />
                    <div class="bot-list-item__copy">
                      <div class="bot-list-item__title">
                        {{ bot.name || bot.id }}
                      </div>
                      <div class="bot-list-item__subtitle">
                        <span
                          class="bot-list-item__status-dot"
                          :class="getBotStatusClass(bot)"
                        ></span>
                        <span>{{ getBotStatusLabel(bot) }}</span>
                        <span v-if="bot.adapter">· {{ bot.adapter }}</span>
                      </div>
                    </div>
                  </button>
                </div>
              </div>

              <div v-else-if="!loading" class="bot-list-empty">
                <v-icon size="42" color="grey-lighten-1"
                  >mdi-robot-outline</v-icon
                >
                <p>暂无已配置的平台</p>
                <p class="text-caption">
                  点「新增平台」创建（写入 data/config/bots），并可在表单里
                  直接填 Discord token（保存到后端 .env.local，只显示掩码）。
                </p>
              </div>
            </div>
          </aside>

          <div class="platform-workbench__divider"></div>

          <main class="platform-workbench__main">
            <div v-if="selectedBot" class="platform-detail">
              <div class="platform-detail__head">
                <img
                  :src="getBotIcon(selectedBot)"
                  class="platform-detail__icon"
                  alt="bot logo"
                />
                <div class="platform-detail__copy">
                  <h2 class="platform-detail__title">
                    {{ selectedBot.name || selectedBot.id }}
                  </h2>
                  <div class="platform-detail__subtitle">
                    {{ selectedBot.id }} · 适配器 {{ selectedBot.adapter }}
                  </div>
                </div>
                <v-chip
                  size="small"
                  :color="selectedBot.state === 'crashed' ? 'error' : selectedBot.running ? 'success' : 'default'"
                >
                  {{ selectedBot.state === 'crashed' ? "启动失败" : selectedBot.running ? "运行中" : "已停止" }}
                </v-chip>
                <v-switch
                  :model-value="selectedBot.enabled"
                  :loading="toggling"
                  color="success"
                  density="compact"
                  hide-details
                  :label="selectedBot.enabled ? '已启用' : '已停用'"
                  @update:model-value="toggleEnabled(selectedBot, $event)"
                />
                <v-btn
                  size="small"
                  variant="tonal"
                  :loading="testing"
                  @click="testConnection(selectedBot)"
                >
                  测试连接
                </v-btn>
                <v-btn
                  size="small"
                  variant="tonal"
                  color="warning"
                  :loading="restarting"
                  @click="restart(selectedBot)"
                >
                  重启
                </v-btn>
                <v-btn size="small" variant="text" @click="openEdit(selectedBot)">
                  编辑
                </v-btn>
                <v-btn
                  size="small"
                  variant="text"
                  color="error"
                  :loading="deleting"
                  @click="deleteBot(selectedBot)"
                >
                  删除
                </v-btn>
              </div>

              <v-alert
                v-if="selectedBot.state === 'crashed'"
                type="error"
                variant="tonal"
                class="mb-4"
              >
                启动失败{{ selectedBot.last_error ? `：${selectedBot.last_error}` : "" }}。进程与控制台未受影响；修复配置后点「重启」重试。
              </v-alert>
              <v-alert
                v-if="notice"
                type="info"
                variant="tonal"
                class="mb-4"
                closable
                @click:close="notice = ''"
              >
                {{ notice }}
              </v-alert>
              <v-alert
                v-if="testResult"
                :type="testResult.ok ? 'success' : 'warning'"
                variant="tonal"
                class="mb-4"
                closable
                @click:close="testResult = null"
              >
                测试连接：{{ testResult.label }}
                <span v-if="testResult.detail">（{{ testResult.detail }}）</span>
              </v-alert>

              <v-alert
                v-if="error"
                type="error"
                variant="tonal"
                class="mb-4"
                closable
                @click:close="error = ''"
              >
                {{ error }}
              </v-alert>

              <v-card variant="outlined" class="mb-4">
                <v-card-title>网关</v-card-title>
                <v-card-text>
                  <v-table density="compact">
                    <tbody>
                      <tr>
                        <td class="text-medium-emphasis">连接状态</td>
                        <td>
                          {{
                            gatewayStatusLabel(selectedGateway)
                          }}
                        </td>
                      </tr>
                      <tr>
                        <td class="text-medium-emphasis">延迟</td>
                        <td>
                          {{
                            selectedGateway?.ping !== undefined &&
                            selectedGateway.ping >= 0
                              ? `${selectedGateway.ping} ms`
                              : "—"
                          }}
                        </td>
                      </tr>
                      <tr v-if="selectedGateway?.username">
                        <td class="text-medium-emphasis">用户名</td>
                        <td>{{ selectedGateway.username }}</td>
                      </tr>
                      <tr v-if="selectedGateway?.guilds !== undefined">
                        <td class="text-medium-emphasis">服务器数</td>
                        <td>{{ selectedGateway.guilds }}</td>
                      </tr>
                      <tr>
                        <td class="text-medium-emphasis">重连次数</td>
                        <td>{{ selectedGateway?.reconnects ?? "—" }}</td>
                      </tr>
                      <tr>
                        <td class="text-medium-emphasis">模型供应商 / 模型</td>
                        <td>
                          {{ selectedBot.provider || "—" }} /
                          {{ selectedBot.model || "—" }}
                        </td>
                      </tr>
                      <tr>
                        <td class="text-medium-emphasis">会话数</td>
                        <td>{{ selectedBot.sessions }}</td>
                      </tr>
                      <tr v-if="selectedBot.configFile">
                        <td class="text-medium-emphasis">配置文件</td>
                        <td>{{ selectedBot.configFile }}</td>
                      </tr>
                      <tr>
                        <td class="text-medium-emphasis">Discord token</td>
                        <td>
                          <template v-if="selectedBot.discordToken?.configured">
                            {{ selectedBot.discordToken.masked }}
                            <span class="text-medium-emphasis">
                              （{{ selectedBot.discordToken.envName }} ·
                              {{ selectedBot.discordToken.source === "process-env" ? "进程环境" : ".env.local" }}）
                            </span>
                          </template>
                          <span v-else class="text-medium-emphasis">
                            未配置：点「编辑」填入 token
                          </span>
                        </td>
                      </tr>
                    </tbody>
                  </v-table>
                </v-card-text>
              </v-card>

              <v-card
                v-if="selectedBot.plugins?.length"
                variant="outlined"
                class="mb-4"
              >
                <v-card-title>插件</v-card-title>
                <v-data-table
                  :headers="pluginHeaders"
                  :items="selectedBot.plugins"
                  density="compact"
                  :items-per-page="20"
                />
              </v-card>

              <v-card
                v-if="selectedBot.modelHealth !== undefined"
                variant="outlined"
                class="mb-4"
              >
                <v-card-title>模型健康</v-card-title>
                <v-card-text>
                  <pre
                    class="text-body-2"
                    style="white-space: pre-wrap"
                    >{{ JSON.stringify(selectedBot.modelHealth, null, 2) }}</pre
                  >
                </v-card-text>
              </v-card>

              <v-alert type="info" variant="tonal">
                新增 / 编辑 / 删除 / 启停走 /api/v1/bots，写入配置文件
                （data/config/bots），经配置热重载（默认开）生效，热重载关闭时需重启进程；
                每次写入的生效方式以后端返回说明为准。Discord token 可在编辑表单直接填：
                保存到后端 &lt;DATA_DIR&gt;/.env.local（0600）的
                MOHO_BOT_&lt;ID&gt;_DISCORD_TOKEN，YAML 不落明文，页面只显示掩码；
                进程环境同名变量（或 DISCORD_TOKEN）优先于文件。
                插件重载与服务器清单见
                <router-link to="/bots">机器人页</router-link>。
              </v-alert>
            </div>

            <div v-else class="platform-empty-state">
              <v-alert
                v-if="notice"
                type="info"
                variant="tonal"
                class="mb-4"
                closable
                @click:close="notice = ''"
              >
                {{ notice }}
              </v-alert>
              <v-alert
                v-if="error"
                type="error"
                variant="tonal"
                class="mb-4"
                closable
                @click:close="error = ''"
              >
                {{ error }}
              </v-alert>
              <v-icon size="48" color="grey-lighten-1"
                >mdi-cursor-default-click</v-icon
              >
              <p>选择一个平台查看网关状态，或点「新增平台」创建</p>
            </div>
          </main>
        </div>
      </div>
    </v-container>

    <v-dialog v-model="formDialog" max-width="560">
      <v-card>
        <v-card-title>
          {{ formMode === "create" ? "新增平台" : `编辑平台 ${form.id}` }}
        </v-card-title>
        <v-card-text>
          <v-alert
            v-if="formError"
            type="error"
            variant="tonal"
            class="mb-4"
            closable
            @click:close="formError = ''"
          >
            {{ formError }}
          </v-alert>
          <v-text-field
            v-if="formMode === 'create'"
            v-model="form.id"
            label="平台 ID"
            hint="字母/数字开头，含 . _ -，最长 64 字符；会成为配置文件名 data/config/bots/<ID>.yaml，创建后不可改"
            persistent-hint
            class="mb-3"
          />
          <v-text-field v-model="form.name" label="名称" class="mb-3" />
          <v-text-field
            v-model="form.provider"
            label="模型供应商（ai.provider，可选）"
            :hint="formMode === 'edit' ? '留空 = 不修改' : '留空 = 用默认配置'"
            persistent-hint
            class="mb-3"
          />
          <v-text-field
            v-model="form.model"
            label="模型（ai.model，可选）"
            :hint="formMode === 'edit' ? '留空 = 不修改' : '留空 = 用默认配置'"
            persistent-hint
            class="mb-3"
          />
          <v-text-field
            v-model="form.discordToken"
            label="Discord token（直接填）"
            type="password"
            autocomplete="off"
            :placeholder="
              formMode === 'edit' && selectedBot?.discordToken?.configured
                ? `已保存 ${selectedBot.discordToken.masked}，留空保留`
                : '粘贴 Discord Bot token'
            "
            hint="保存到后端 <DATA_DIR>/.env.local（0600），不写入 YAML，页面只显示掩码；留空 = 不修改"
            persistent-hint
            class="mb-3"
          />
          <v-switch
            v-model="form.enabled"
            color="success"
            density="compact"
            hide-details
            :label="form.enabled ? '启用' : '停用'"
          />
          <v-alert type="info" variant="tonal" class="mt-3">
            仅支持 Discord。token 保存到后端 .env.local 的
            MOHO_BOT_&lt;ID&gt;_DISCORD_TOKEN，经配置热重载生效（热重载关闭时需重启进程）；
            若进程环境已设同名变量或 DISCORD_TOKEN，它会覆盖文件值，保存结果会明示。
          </v-alert>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn variant="text" :disabled="saving" @click="formDialog = false">
            取消
          </v-btn>
          <v-btn color="primary" variant="tonal" :loading="saving" @click="saveForm">
            保存
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-snackbar
      v-model="snackbar.show"
      :timeout="3000"
      :color="snackbar.color"
      elevation="6"
      location="top"
    >
      {{ snackbar.message }}
    </v-snackbar>
  </div>
</template>

<script setup lang="ts">
// 平台页（AstrBot 平台页的最小改造）：保留列表+详情布局，接 v1 真接口
// list / get / create / update / delete / enabled / test / restart。
// 写操作落 data/config/bots/<id>.yaml，靠热重载或重启生效，后端 note
// 原样展示、报错原样呈现，不假成功；Discord token 表单直接填，后端
// 分流到 <DATA_DIR>/.env.local（0600），列表/详情只回掩码。
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { botApi } from "@/api/v1";
import { getPlatformIcon } from "@/utils/platformUtils";
import { askForConfirmation, useConfirmDialog } from "@/utils/confirmDialog";
import {
  botTestOutcome,
  botTogglePlan,
  botWriteNote,
  buildBotCreateConfig,
  buildBotUpdateConfig,
  gatewayStatusLabel,
  normalizeBot,
  pageErrorMessage,
} from "@/utils/mohoPages.mjs";

interface GatewayView {
  connected?: boolean;
  state?: string;
  configured?: boolean;
  fallback?: boolean;
  fallbackReason?: string;
  platform?: string;
  ping?: number;
  username?: string;
  guilds?: number;
  reconnects?: number;
}

interface BotRow {
  id: string;
  name: string;
  adapter: string;
  type: string;
  provider: string | null;
  model: string | null;
  running: boolean;
  state?: string;
  last_error?: string | null;
  restarts?: number;
  enabled: boolean;
  configured: boolean;
  configFile: string;
  sessions: number;
  gateway: GatewayView;
  plugins: { id: string; state: string; errors: number }[];
  modelHealth?: unknown;
  discordToken?: {
    configured: boolean;
    masked: string;
    envName: string;
    source: string;
    overriddenByProcessEnv: boolean;
  };
}

const confirmDialog = useConfirmDialog();
const loading = ref(false);
const restarting = ref(false);
const toggling = ref(false);
const testing = ref(false);
const saving = ref(false);
const deleting = ref(false);
const formDialog = ref(false);
const formMode = ref<"create" | "edit">("create");
const formError = ref("");
const form = ref({
  id: "",
  name: "",
  provider: "",
  model: "",
  enabled: true,
  discordToken: "",
});
const error = ref("");
const notice = ref("");
const testResult = ref<{ ok: boolean; label: string; detail: string } | null>(null);
const bots = ref<BotRow[]>([]);
const selectedBotId = ref<string | null>(null);
const snackbar = ref({ show: false, message: "", color: "success" });
let refreshInterval: number | null = null;

const selectedBot = computed(
  () => bots.value.find((bot) => bot.id === selectedBotId.value) || null,
);
const selectedGateway = computed<GatewayView | null>(
  () => selectedBot.value?.gateway ?? null,
);

const botOptions = computed(() =>
  bots.value.map((bot) => ({
    title: bot.name || bot.id,
    subtitle: `${getBotStatusLabel(bot)} · ${bot.adapter || ""}`,
    value: bot.id,
    bot,
  })),
);

const pluginHeaders = [
  { title: "ID", key: "id" },
  { title: "状态", key: "state" },
  { title: "错误", key: "errors" },
];

onMounted(() => {
  load();
  refreshInterval = window.setInterval(() => load(true), 5000);
});

onBeforeUnmount(() => {
  if (refreshInterval) {
    window.clearInterval(refreshInterval);
  }
});

watch(selectedBotId, () => {
  testResult.value = null;
  loadDetail();
});

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const res = await botApi.list();
    const list = (res.data?.data?.bots ?? []).map((bot) =>
      normalizeBot(bot),
    ) as BotRow[];
    bots.value = list;
    if (
      selectedBotId.value &&
      !list.some((bot) => bot.id === selectedBotId.value)
    ) {
      selectedBotId.value = null;
    }
    if (!selectedBotId.value && list.length) {
      selectedBotId.value = list[0].id;
    }
    if (!silent) error.value = "";
  } catch (e) {
    if (!silent) error.value = pageErrorMessage(e, "读取平台列表失败");
  } finally {
    if (!silent) loading.value = false;
  }
}

async function loadDetail() {
  const botId = selectedBotId.value;
  if (!botId) return;
  try {
    const res = await botApi.get(botId);
    const detail = res.data?.data?.bot;
    if (!detail) return;
    const normalized = normalizeBot(detail) as BotRow;
    const index = bots.value.findIndex((bot) => bot.id === botId);
    if (index >= 0) bots.value.splice(index, 1, normalized);
  } catch (e) {
    // 详情失败不清空列表已有数据，只提示。
    error.value = pageErrorMessage(e, "读取平台详情失败");
  }
}

function openCreate() {
  formMode.value = "create";
  form.value = {
    id: "",
    name: "",
    provider: "",
    model: "",
    enabled: true,
    discordToken: "",
  };
  formError.value = "";
  formDialog.value = true;
}

function openEdit(bot: BotRow) {
  formMode.value = "edit";
  form.value = {
    id: bot.id,
    name: bot.name || bot.id,
    provider: bot.provider || "",
    model: bot.model || "",
    enabled: bot.enabled,
    // 明文永不回填；留空 = 保留已保存 token。
    discordToken: "",
  };
  formError.value = "";
  formDialog.value = true;
}

async function saveForm() {
  saving.value = true;
  formError.value = "";
  try {
    const isCreate = formMode.value === "create";
    let config;
    config = isCreate
      ? buildBotCreateConfig(form.value)
      : buildBotUpdateConfig(form.value);
    const res = isCreate
      ? await botApi.create(config)
      : await botApi.update(form.value.id, config);
    const savedBot = res.data?.data?.bot as { id?: string } | undefined;
    const savedId = savedBot?.id || form.value.id;
    formDialog.value = false;
    form.value.discordToken = "";
    notice.value = botWriteNote(res.data?.data);
    showToast(isCreate ? `平台 ${savedId} 已创建。` : `平台 ${savedId} 已保存。`, "success");
    await load(true);
    if (bots.value.some((bot) => bot.id === savedId)) {
      selectedBotId.value = savedId;
    }
  } catch (e) {
    // 校验错误与后端报错原样留在对话框里，不关窗、不假成功。
    formError.value = pageErrorMessage(e, "保存平台失败");
  } finally {
    saving.value = false;
  }
}

async function deleteBot(bot: BotRow) {
  const confirmed = await askForConfirmation(
    `删除平台 ${bot.name || bot.id}？将停掉运行中的实例并移除配置文件` +
      `${bot.configFile ? `（${bot.configFile}）` : ""}，环境变量里的 token 不会被删除。`,
    confirmDialog,
  );
  if (!confirmed) return;
  deleting.value = true;
  error.value = "";
  try {
    const res = await botApi.delete(bot.id);
    notice.value = botWriteNote(res.data?.data);
    showToast(`平台 ${bot.name || bot.id} 已删除。`, "success");
    selectedBotId.value = null;
    await load(true);
  } catch (e) {
    error.value = pageErrorMessage(e, "删除平台失败");
  } finally {
    deleting.value = false;
  }
}

async function toggleEnabled(bot: BotRow, next: boolean | null) {
  const plan = botTogglePlan(bot, Boolean(next));
  if (plan.kind === "noop") return;
  toggling.value = true;
  error.value = "";
  try {
    const res = await botApi.setEnabled(bot.id, { enabled: Boolean(next) });
    notice.value = botWriteNote(res.data?.data);
    showToast(
      `平台 ${bot.name} 已${next ? "启用" : "停用"}。`,
      "success",
    );
    await load(true);
  } catch (e) {
    error.value = pageErrorMessage(e, next ? "启用平台失败" : "停用平台失败");
    await load(true);
  } finally {
    toggling.value = false;
  }
}

async function testConnection(bot: BotRow) {
  testing.value = true;
  error.value = "";
  try {
    const res = await botApi.test(bot.id);
    testResult.value = botTestOutcome(res.data?.data ?? {});
  } catch (e) {
    error.value = pageErrorMessage(e, "测试连接失败");
  } finally {
    testing.value = false;
  }
}

async function restart(bot: BotRow) {
  const confirmed = await askForConfirmation(
    `重启平台 ${bot.name || bot.id}？进行中的会话会被打断。`,
    confirmDialog,
  );
  if (!confirmed) return;
  restarting.value = true;
  error.value = "";
  try {
    await botApi.restart(bot.id);
    showToast("平台重启请求已发送。", "success");
    await load(true);
  } catch (e) {
    error.value = pageErrorMessage(e, "重启失败");
  } finally {
    restarting.value = false;
  }
}

function getBotIcon(bot: BotRow | null | undefined) {
  return getPlatformIcon(bot?.adapter || bot?.id || "") || "/favicon.svg";
}

function getBotStatusLabel(bot: BotRow) {
  if (bot.state === "crashed") return "启动失败";
  if (!bot.running) return "已停止";
  return `运行中 · ${gatewayStatusLabel(bot.gateway)}`;
}

function getBotStatusClass(bot: BotRow) {
  if (bot.state === "crashed") return "bot-list-item__status-dot--error";
  if (!bot.running) return "bot-list-item__status-dot--disabled";
  if (bot.gateway?.connected) return "bot-list-item__status-dot--success";
  return "bot-list-item__status-dot--warning";
}

function showToast(message: string, type: "success" | "error") {
  snackbar.value = {
    show: true,
    message,
    color: type === "error" ? "error" : "success",
  };
}
</script>

<style scoped>
.platform-page {
  --platform-border: rgba(var(--v-theme-on-surface), 0.08);
  --platform-surface: rgb(var(--v-theme-surface));
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  overflow: hidden;
  width: 100%;
}

.platform-page > .v-container {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.platform-content {
  display: flex;
  flex: 1;
  margin: 0 auto;
  max-width: 1200px;
  min-height: 0;
  padding: 16px 12px 12px;
  width: 100%;
}

.platform-workbench {
  background: var(--platform-surface);
  border: 1px solid var(--platform-border);
  border-radius: 16px;
  display: grid;
  flex: 1;
  grid-template-columns: minmax(280px, 320px) 1px minmax(0, 1fr);
  min-height: 0;
  overflow: hidden;
  width: 100%;
}

.platform-workbench__sidebar,
.platform-workbench__main {
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}

.platform-workbench__divider {
  background: var(--platform-border);
}

.platform-workbench__main {
  display: flex;
}

.bot-list-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: hidden;
}

.bot-list-panel__head {
  align-items: center;
  display: flex;
  flex: 0 0 auto;
  gap: 12px;
  justify-content: space-between;
  padding: 20px 20px 12px;
  position: relative;
}

.bot-list-panel__progress {
  bottom: 0;
  left: 0;
  position: absolute;
  right: 0;
}

.bot-list-panel__title {
  font-size: 16px;
  font-weight: 650;
  line-height: 1.3;
  margin: 0;
}

.bot-list-panel__mobile-controls {
  align-items: center;
  display: none;
  gap: 8px;
  padding: 0 16px 12px;
}

.bot-list-panel__mobile-controls > .v-select {
  flex: 1;
  min-width: 0;
}

.bot-mobile-selection {
  align-items: center;
  display: flex;
  gap: 8px;
  min-width: 0;
}

.bot-mobile-selection span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bot-list {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px 12px 16px;
}

.bot-list-item {
  align-items: center;
  border-radius: 12px;
  display: flex;
  min-width: 0;
}

.bot-list-item:hover,
.bot-list-item--active {
  background: rgba(var(--v-theme-on-surface), 0.05);
}

.bot-list-item__main {
  align-items: center;
  background: transparent;
  border: 0;
  color: inherit;
  cursor: pointer;
  display: flex;
  flex: 1;
  gap: 10px;
  min-width: 0;
  padding: 10px 4px 10px 12px;
  text-align: left;
}

.bot-list-icon {
  flex: 0 0 auto;
  height: 30px;
  object-fit: contain;
  width: 30px;
}

.bot-list-icon--mobile {
  height: 24px;
  width: 24px;
}

.bot-list-item__copy {
  flex: 1;
  min-width: 0;
}

.bot-list-item__title {
  font-size: 14px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bot-list-item__subtitle {
  align-items: center;
  color: rgba(var(--v-theme-on-surface), 0.54);
  display: flex;
  font-size: 12px;
  gap: 4px;
  line-height: 1.4;
  margin-top: 4px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bot-list-item__status-dot {
  background: rgba(var(--v-theme-on-surface), 0.35);
  border-radius: 50%;
  flex: 0 0 auto;
  height: 7px;
  width: 7px;
}

.bot-list-item__status-dot--success {
  background: rgb(var(--v-theme-success));
}

.bot-list-item__status-dot--error {
  background: rgb(var(--v-theme-error));
}

.bot-list-item__status-dot--warning {
  background: rgb(var(--v-theme-warning));
}

.bot-list-empty,
.platform-empty-state {
  align-items: center;
  color: rgba(var(--v-theme-on-surface), 0.56);
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 12px;
  justify-content: center;
  padding: 24px;
  text-align: center;
}

.bot-list-empty p,
.platform-empty-state p {
  font-size: 13px;
  margin: 0;
}

.platform-empty-state {
  min-height: 420px;
}

.platform-detail {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 20px;
}

.platform-detail__head {
  align-items: center;
  display: flex;
  gap: 12px;
  margin-bottom: 16px;
}

.platform-detail__icon {
  flex: 0 0 auto;
  height: 36px;
  object-fit: contain;
  width: 36px;
}

.platform-detail__copy {
  flex: 1;
  min-width: 0;
}

.platform-detail__title {
  font-size: 18px;
  font-weight: 650;
  line-height: 1.3;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.platform-detail__subtitle {
  color: rgba(var(--v-theme-on-surface), 0.54);
  font-size: 12px;
  margin-top: 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 960px) {
  .platform-workbench {
    grid-template-columns: 1fr;
    grid-template-rows: auto 1px minmax(0, 1fr);
  }

  .platform-workbench__divider {
    height: 1px;
  }

  .bot-list-panel {
    height: auto;
  }

  .bot-list-panel__head {
    align-items: stretch;
    flex-direction: column;
    gap: 10px;
    padding: 16px 16px 8px;
  }

  .bot-list-panel__head :deep(.v-btn) {
    align-self: flex-start;
  }

  .bot-list-panel__mobile-controls {
    display: flex;
  }

  .bot-list {
    display: none;
  }

  .bot-list-empty {
    min-height: 160px;
  }
}

@media (max-width: 600px) {
  .platform-content {
    padding-inline: 4px;
  }

  .platform-workbench {
    border-radius: 12px;
  }

  .platform-empty-state {
    min-height: 260px;
  }
}
</style>
