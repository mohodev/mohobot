<script setup lang="ts" generic="T extends Record<string, unknown>">
export interface TableColumn {
  key: string;
  label: string;
  align?: 'start' | 'center' | 'end';
  width?: string;
}

// Data table: header surface-container, inset row dividers (see style notes).
// Cell rendering: default String(row[key]); override via #cell-<key>="{ row }".
withDefaults(
  defineProps<{
    columns: TableColumn[];
    rows: T[];
    rowKey?: string;
    emptyText?: string;
    clickable?: boolean;
  }>(),
  { rowKey: 'id', emptyText: '' },
);
defineEmits<{ 'row-click': [row: T] }>();
</script>

<template>
  <div class="moa-table-wrap">
    <table class="moa-table">
      <thead>
        <tr>
          <th
            v-for="column in columns"
            :key="column.key"
            :style="{ width: column.width, textAlign: column.align ?? 'start' }"
          >
            {{ column.label }}
          </th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="(row, index) in rows"
          :key="String(row[rowKey] ?? index)"
          :class="{ 'is-clickable': clickable }"
          @click="clickable && $emit('row-click', row)"
        >
          <td
            v-for="column in columns"
            :key="column.key"
            :style="{ textAlign: column.align ?? 'start' }"
          >
            <slot :name="`cell-${column.key}`" :row="row" :value="row[column.key]">
              {{ row[column.key] ?? '' }}
            </slot>
          </td>
        </tr>
        <tr v-if="rows.length === 0">
          <td :colspan="columns.length" class="moa-table-empty">
            <slot name="empty">{{ emptyText }}</slot>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
/*
 * 表格与分割线（pad-10 精修）：
 * - 分割线遵循 M3 divider 规范：1px、outline-variant 低强调色
 *   （https://m3.material.io/components/dividers；Compose Material3
 *   HorizontalDivider 默认值 thickness=1.dp / color=outlineVariant，
 *   见 https://alexzh.com/jetpack-compose-divider/）。
 *   inset 变体让线端对齐内容起止：首列线从内容左缘（16px padding）起、
 *   末列线到内容右缘止，不再全宽贴边；中间列连续不断。
 * - hover/pressed 用 M3 state layer 官方不透明度：hover 8%、pressed 10%，
 *   颜色取内容色 on-surface，且只给可点击行（state layer 表示可交互，
 *   不可点击行不冒充）：
 *   https://m3.material.io/foundations/interaction/states/state-layers
 * - 容器外角 28px 与 Card 分组卡一致（Settings expressive 分组语言的
 *   二手观察，非 M3/AOSP 官方常量，层级说明见 Card.vue）；嵌在
 *   pad-none Card 内时去掉自身描边，避免双层容器边框叠加。
 * - 行高：表头 48px、数据行至少 52px，贴近 Settings 分组行密度，
 *   又保留表格可扫读性；表头降为 label-medium + semibold，
 *   与 body-medium 正文拉开字阶。
 */
.moa-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-xl);
  background: var(--moa-color-surface-container-lowest);
}
:global(.moa-card.pad-none) > .moa-table-wrap { border: 0; }
.moa-table { width: 100%; border-collapse: collapse; }
.moa-table th {
  height: 48px;
  padding: var(--moa-space-3) var(--moa-space-4);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-medium);
  line-height: var(--moa-type-label-medium-line);
  font-weight: var(--moa-weight-semibold);
  white-space: nowrap;
}
.moa-table td {
  height: 52px;
  padding: var(--moa-space-3) var(--moa-space-4);
  background-image: linear-gradient(
    var(--moa-color-outline-variant),
    var(--moa-color-outline-variant)
  );
  background-repeat: no-repeat;
  background-position: 0 0;
  background-size: 100% 1px;
  font-size: var(--moa-type-body-medium);
  line-height: var(--moa-type-body-medium-line);
  color: var(--moa-color-on-surface);
  vertical-align: middle;
}
/* inset 线端对齐首/末列内容边缘（16px 单元格 padding）。 */
.moa-table td:first-child {
  background-position: var(--moa-space-4) 0;
  background-size: calc(100% - var(--moa-space-4)) 1px;
}
.moa-table td:last-child {
  background-size: calc(100% - var(--moa-space-4)) 1px;
}
.moa-table td:first-child:last-child {
  background-position: var(--moa-space-4) 0;
  background-size: calc(100% - var(--moa-space-4) * 2) 1px;
}
.moa-table tbody tr { transition: background-color var(--moa-duration-short4) var(--moa-ease-standard); }
.moa-table tbody tr.is-clickable { cursor: pointer; }
.moa-table tbody tr.is-clickable:hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 8%, transparent);
}
.moa-table tbody tr.is-clickable:active {
  background: color-mix(in srgb, var(--moa-color-on-surface) 10%, transparent);
}
.moa-table-empty {
  text-align: center !important;
  padding: var(--moa-space-8) var(--moa-space-4) !important;
  color: var(--moa-color-on-surface-variant) !important;
}
</style>
