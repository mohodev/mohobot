import { defineStore } from "pinia";
import { mohoApi } from "@/api/moho";
import { httpClient } from "@/api/http";
import { normalizeVersion, versionFromStatsPayload } from "@/brand.mjs";

export const useCommonStore = defineStore("common", {
  state: () => ({
    startTime: -1,
    // MohoBot 真实版本（GET /api/v1/stats/version）。
    // astrbotVersion 是历史字段名（插件版本兼容检查在用），与 version 同步；
    // 新代码请读 version。
    version: "",
    astrbotVersion: "",
    dashboardVersion: "",

    pluginMarketData: [],
    pluginMarketDataBySource: {},
  }),
  actions: {
    // MohoBot exposes no process start-time endpoint (GET /api/status only
    // returns the current time and bot snapshots), so restart detection is
    // done by probing liveness instead: see probeBackend().
    async fetchStartTime() {
      return 0;
    },
    // True when the MohoBot backend answers GET /api/status, false otherwise.
    async probeBackend() {
      try {
        await mohoApi.runtimeStatus();
        return true;
      } catch (_error) {
        return false;
      }
    },
    setAstrBotVersion(version, dashboardVersion = "") {
      const normalized = normalizeVersion(version);
      this.version = normalized;
      this.astrbotVersion = normalized;
      this.dashboardVersion = normalizeVersion(dashboardVersion);
    },
    // 真实版本号：读后端 /api/v1/stats/version（package.json 版本），
    // 不再恒空。失败时保持已有值并返回它，调用方决定是否提示。
    async fetchAstrBotVersion(force = false) {
      if (this.version && !force) {
        return this.version;
      }
      const res = await httpClient.get("/api/v1/stats/version");
      const { version, dashboardVersion } = versionFromStatsPayload(res.data);
      if (version) {
        this.setAstrBotVersion(version, dashboardVersion);
      }
      return this.version;
    },
    // 新代码入口，与 fetchAstrBotVersion 同义。
    async fetchVersion(force = false) {
      return this.fetchAstrBotVersion(force);
    },
    getStartTime() {
      if (this.startTime !== -1) {
        return this.startTime;
      }
      this.fetchStartTime().catch(() => {});
      return this.startTime;
    },
    // MohoBot has no plugin market: this never hits the network and always
    // returns an empty collection. Callers (update checks, source binding)
    // treat an empty market as "no updates available".
    async getPluginCollections() {
      return [];
    },
  },
});
