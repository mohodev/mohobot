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
/*
 * Pad 双栏（list-detail）布局，参数出处：
 * - AOSP com.android.settings res/values/config.xml：
 *   config_activity_embed_split_ratio = 0.3636（左栏占窗宽比）、
 *   config_activity_embed_split_min_sw_dp = 600、
 *   config_activity_embed_split_min_cur_dp = 720；
 *   ActivityEmbeddingUtils.MIN_REGULAR_HOMEPAGE_LAYOUT_WIDTH_DP = 380
 *   （左栏完整主页布局的最小宽，此处用作左栏宽上限）。
 * - M3 breakpoints：compact <600 / medium 600–839 / expanded 840–1199 /
 *   large 1200–1599 / extra-large ≥1600；页边距 compact 16dp、medium 起
 *   24dp，pane 间 spacer 24dp，expanded 固定栏默认 360dp。
 * 适配说明：moa 左栏是纯导航（无 Settings 主页的搜索/账户卡），故左栏
 * 按 0.3636 比例生长但封顶 360/380px，不照搬比例无限变宽；详情栏内容
 * 封顶既有 token --moa-content-max-width(1440px) 并在栏内居中。
 * 窄屏单栏折叠（侧栏转抽屉）由 Sidebar/AppBar 的既有 960px 断点负责，
 * 本文件只在其之上叠加双栏比例与边距分档，不改其行为。
 */
.moa-shell {
  /* 当前档位的详情栏页边距（M3 margin），各断点覆写 */
  --moa-shell-margin: var(--moa-space-6); /* 24px */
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
  /* 预留滚动条槽，双栏比例不因滚动条出现而抖动 */
  scrollbar-gutter: stable;
  padding-block: var(--moa-shell-margin);
  /* 内容最大宽 + 栏内居中：栏宽超过上限时多余空间转为两侧边距；
     起始侧最小 24px 即 M3 pane spacer，栏间不再叠加 gap
     （ActivityEmbedding 双栏本就是相邻贴合、无间隙）。 */
  padding-inline: max(
    var(--moa-shell-margin),
    calc((100% - var(--moa-content-max-width)) / 2)
  );
}

/* compact（<600，M3）：单栏，页边距 16dp */
@media (max-width: 599px) {
  .moa-shell { --moa-shell-margin: var(--moa-space-4); }
}

/* medium（600–839，M3）：仍单栏（抽屉），页边距升 24dp（默认值） */

/* 双栏生效区：expanded 起且侧栏已脱离抽屉形态（既有 960px 断点之上）。
   左栏宽 = clamp(既有 272px, 0.3636×窗宽, M3 expanded 固定栏 360px)，
   经 CSS 变量覆写传入 Sidebar，不改其组件；rail 折叠宽不受影响。 */
@media (min-width: 961px) {
  .moa-shell {
    --moa-sidebar-width: clamp(272px, 36.36vw, 360px);
  }
  /* 双栏分割线：1px outline-variant（M3 divider），与左栏 tonal 色面叠加 */
  .moa-shell-main {
    border-inline-start: 1px solid var(--moa-color-outline-variant);
  }
}

/* large（≥1200，M3）：左栏上限放宽到 AOSP 主页完整布局宽 380px；
   extra-large（≥1600）左栏保持 380px 封顶，多余宽度全给详情栏，
   详情内容由上面的 max-width 公式居中，不再无限拉伸。 */
@media (min-width: 1200px) {
  .moa-shell {
    --moa-sidebar-width: clamp(320px, 36.36vw, 380px);
  }
}
</style>
