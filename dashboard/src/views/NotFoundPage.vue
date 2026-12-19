<script setup lang="ts">
import { useRouter } from 'vue-router';
import { useI18n } from '@/i18n';
import { Button, Card, EmptyState } from '@/ui';

const { t } = useI18n();
const router = useRouter();
</script>

<template>
  <div class="moa-not-found">
    <Card variant="filled" padding="lg">
      <EmptyState icon="search" :title="t('notFound.title')" :description="t('notFound.body')">
        <Button icon="home" @click="router.push('/welcome')">
          {{ t('notFound.backHome') }}
        </Button>
      </EmptyState>
    </Card>
  </div>
</template>

<style scoped>
.moa-not-found { max-width: 640px; margin: 0 auto; }
</style>
