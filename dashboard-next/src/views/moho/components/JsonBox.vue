<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ value: unknown }>();
const text = computed(() =>
  typeof props.value === 'string'
    ? props.value
    : JSON.stringify(props.value, null, 2),
);
</script>

<template>
  <pre class="p7-result">{{ text }}</pre>
</template>
