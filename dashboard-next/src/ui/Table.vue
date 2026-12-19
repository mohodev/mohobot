<script setup lang="ts" generic="T extends Record<string, unknown>">
export interface TableColumn {
  key: string;
  label: string;
  align?: 'start' | 'center' | 'end';
  width?: string;
}

// Data table: header surface-container, row dividers outline-variant.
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
.moa-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--moa-color-outline-variant);
  border-radius: var(--moa-radius-card);
  background: var(--moa-color-surface-container-lowest);
}
.moa-table { width: 100%; border-collapse: collapse; }
.moa-table th {
  padding: var(--moa-space-3) var(--moa-space-4);
  background: var(--moa-color-surface-container);
  color: var(--moa-color-on-surface-variant);
  font-size: var(--moa-type-label-large);
  font-weight: var(--moa-weight-medium);
  white-space: nowrap;
}
.moa-table td {
  padding: var(--moa-space-3) var(--moa-space-4);
  border-top: 1px solid var(--moa-color-outline-variant);
  font-size: var(--moa-type-body-medium);
  color: var(--moa-color-on-surface);
  vertical-align: middle;
}
.moa-table tbody tr { transition: background-color var(--moa-duration-short4) var(--moa-ease-standard); }
.moa-table tbody tr.is-clickable { cursor: pointer; }
.moa-table tbody tr:hover {
  background: color-mix(in srgb, var(--moa-color-on-surface) 4%, transparent);
}
.moa-table-empty {
  text-align: center !important;
  padding: var(--moa-space-8) var(--moa-space-4) !important;
  color: var(--moa-color-on-surface-variant) !important;
}
</style>
