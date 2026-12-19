<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from '@/i18n';
import { Card, Chip, EmptyState } from '@/ui';

// Placeholder for pages not yet rewritten (P2-P8). Route, guard and nav
// entry are real; only the page body is pending. Honest stub: it says so.
const route = useRoute();
const { t } = useI18n();
const phase = computed(() => String(route.meta.phase ?? ''));
const title = computed(() =>
  route.meta.titleKey ? t(String(route.meta.titleKey)) : t('stub.title'),
);
</script>

<template>
  <div class="moa-stub">
    <Card variant="filled" padding="lg">
      <EmptyState icon="layers" :title="title" :description="t('stub.body', { phase })">
        <Chip variant="filter" selected>{{ phase }}</Chip>
        <Chip>{{ t('stub.route') }}: {{ route.path }}</Chip>
      </EmptyState>
    </Card>
    <RouterView />
  </div>
</template>

<style scoped>
.moa-stub { max-width: 880px; margin: 0 auto; }
</style>
