# moa UI 组件库（自研）

全部组件只引用 `design/tokens.css` 的 `--moa-*` 变量（AOSP SystemUI
参数），无第三方 UI 依赖。统一从 `@/ui` 导入：

```ts
import { Button, Card, TextField, Tile } from '@/ui';
// toast/confirm 是 store：@/stores/toast、@/stores/confirm
```

规则：页面包缺组件先在这里扩（并更新本清单），不要在页面里复制一份；
不要写死颜色/圆角/时长；图标只用 `Icon` + `icons.ts`（新增图标往
icons.ts 加简单几何路径，24×24、2px 描边，不要贴第三方图标 path 数据）。
P6 新增图标：`image`、`reply`、`wrench`、`chevronUp`、`audio`、`branch`。

## 组件清单

| 组件 | 用途 | 关键 props / 事件 |
|---|---|---|
| `Icon` | 内联 SVG 图标 | `name: IconName`, `size=20` |
| `Button` | 按钮 | `variant: filled\|tonal\|outlined\|text\|danger`, `size: sm\|md\|lg`, `icon`, `loading`, `disabled`, `block`, `type` |
| `IconButton` | 图标按钮（40px，lg=48 触摸档） | `icon`, `label`（必填，无障碍+tooltip）, `variant: standard\|tonal\|filled\|outlined`, `size`, `active`, `disabled` |
| `TextField` | 文本输入（自带 label/hint/error） | `v-model`, `label`, `hint`, `error`, `placeholder`, `type`, `icon`, `multiline`, `rows`, `revealable`（密码眼睛）, `autocomplete`, `inputmode`, `@enter`，`#trailing` 槽 |
| `SearchInput` | 全圆搜索框 | `v-model`, `placeholder`, `disabled`, `@submit` |
| `Select` | 原生 select 换皮 | `v-model`, `options: {value,label,disabled?}[]`, `label/hint/error/placeholder` |
| `Switch` | M3 开关 52×32 | `v-model: boolean`, `label` 或默认槽, `hideLabel`（label 只作 aria-label，表格行内用）, `disabled` |
| `Switch` | M3 开关 52×32 | `v-model: boolean`, `label` 或默认槽, `hideLabel`（label 只作 aria-label）, `disabled` |
| `Checkbox` | 复选框（含半选） | `v-model: boolean`, `label`, `indeterminate`, `disabled` |
| `Card` | 卡片（色面层级，无重阴影） | `variant: filled\|elevated\|outlined`, `padding: none\|md\|lg`, `#header` / `#footer` 槽 |
| `Tile` | QS 磁贴式入口/开关卡（80 高、28 圆角） | `icon`, `label`, `sublabel`, `active`（primary 实心）, `unavailable`（套 alpha）, `disabled`, `#trailing` 槽 |
| `Dialog` | 对话框（28 圆角、scrim 50%） | `v-model: boolean`, `title`, `width=480`, `persistent`, `hideClose`, `#header` / `#actions` 槽，Esc/点 scrim 关闭 |
| `Menu` | 锚定下拉菜单 | `items: MenuItem[] {value,label,icon?,disabled?,danger?,selected?,dividerBefore?}`, `align: start\|end`, `@select(value)`, `#activator="{ toggle, open }"` |
| `Tabs` | 页签 / 分段切换 | `v-model: string`, `items: {value,label,icon?,disabled?,badge?}[]`, `variant: primary\|segmented` |
| `Table` | 数据表 | `columns: {key,label,align?,width?}[]`, `rows`, `rowKey='id'`, `emptyText`, `clickable`, `@row-click`, 单元格槽 `#cell-<key>="{ row, value }"`, `#empty` |
| `ToastHost` | 通知卡宿主（已挂 App.vue，勿重复挂） | 配合 `useToastStore()`：`info/success/warning/error(title, message?)`，队列上限 4 |
| `ConfirmDialog` | 确认框宿主（已挂 App.vue） | 配合 `useConfirmStore().confirm({ title, message?, confirmText?, cancelText?, danger? }): Promise<boolean>` |
| `Chip` | 标签/筛选片/状态片 | `variant: assist\|filter\|input\|suggestion`, `icon`, `selected`, `closable` + `@close`, `disabled`, `tone: neutral\|primary\|success\|warning\|error`（状态容器色） |
| `Progress` | 进度条/环 | `value?: 0-100`（不传=不定式）, `variant: linear\|circular`, `size` |
| `EmptyState` | 空状态 | `icon`, `title`, `description`, 默认槽放动作按钮 |
| `FormField` | 表单字段外壳（label/hint/error） | `label`, `hint`, `error`, `required`, `htmlFor`；TextField/Select 已内含，自定义控件时用 |
| `Alert` | 内联横幅（通知卡语言） | `tone: info\|success\|warning\|error`, `icon`, `closable` + `@close`, `#actions` 槽 |
| `StatCard` | 指标卡（概览/统计网格） | `icon`, `label`, `value`, `sub`, `tone: primary\|success\|warning\|error\|tertiary`（只染图标圆）, `title`, 默认槽 |
| `Alert` | 页内提示条（tonal 容器色面） | `kind: info\|success\|warning\|error`, `title`, `icon`, `closable` + `@close`, `closeLabel` |
| `Slider` | 滑杆（原生 range，键盘可达） | `v-model: number`, `min/max/step`, `disabled`, `label` |
| `Slider` | M3 滑杆（原生 range 换皮） | `v-model: number`, `min/max/step`, `disabled`, `label` |
| `Alert` | 内联提示条（tonal 容器色） | `kind: info\|success\|warning\|error`, `icon`, `#actions` 槽 |
| `Pagination` | 分页器 | `v-model: number`（当前页）, `totalPages`, `siblings=1` |
| `Alert` | 内联提示卡 | `variant: info\|success\|warning\|error`, `closable`, `closeLabel`, `@close` |
| `Combobox` | 可手填的建议输入（原生 datalist） | `v-model: string` 或 `multiple` 时 `string[]`（chip 多选）, `options: string[]`, `label/hint/error/placeholder` |

## 常用组合

```vue
<!-- 表单 -->
<TextField v-model="name" :label="t('x.name')" :error="nameError" icon="user" />
<Switch v-model="enabled" :label="t('common.enabled')" />

<!-- QS 磁贴网格：2 列、8px 间距（宽屏可 4 列） -->
<div class="tile-grid">
  <Tile icon="wifi" :label="..." :active="on" @click="toggle" />
</div>
<style scoped>
.tile-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--moa-tile-gap); }
</style>

<!-- 危险操作确认 + 结果通知 -->
<script setup>
import { useConfirmStore } from '@/stores/confirm';
import { useToastStore } from '@/stores/toast';
async function remove() {
  if (!(await useConfirmStore().confirm({ title: '…', danger: true }))) return;
  await api.delete();
  useToastStore().success('…');
}
</script>

<!-- 菜单 -->
<Menu :items="items" align="end" @select="onSelect">
  <template #activator="{ toggle }">
    <IconButton icon="moreVertical" :label="t('common.actions')" @click="toggle" />
  </template>
</Menu>
```

## 视觉约定（SystemUI 参数，详见 tokens.css 注释）

- 选中态：`secondary-container` 底 + `on-secondary-container` 字
  （导航/页签/Chip）；开关型入口用 Tile 的 active=primary。
- 层级靠 surface-container 色面：页面 `surface`，静息卡
  `surface-container-low`，关态磁贴/搜索框 `surface-container-high`，
  弹窗 `surface-container-high` + 轻影。不要叠重阴影。
- 圆角：磁贴/通知/对话框 28，卡片 16，输入/菜单项 12，Chip 8，
  按钮/开关全圆。信息密集区（表格/列表行）降到 12/8。
- 动效：hover/开关 200ms standard；弹窗/抽屉进场 emphasized-decelerate
  250–400ms、退场 200ms emphasized-accelerate；toast 从上方 -32px 入场。
- 触摸目标 ≥40px，关键操作 48px（`--moa-touch-target`）。
