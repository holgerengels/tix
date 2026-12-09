<script setup>
import { computed } from 'vue';
import { useWorkflowStore } from '../stores/workflow';
import { getAvailableBadges, getBadgeVariant } from '../utils/badges';

const props = defineProps({
  modelValue: {
    type: Array,
    default: () => []
  },
  disabled: {
    type: Boolean,
    default: false
  }
});

const emit = defineEmits(['update:modelValue']);
const workflow = useWorkflowStore();

const availableBadges = computed(() => {
  const list = getAvailableBadges(workflow.config);
  for (const label of (props.modelValue || [])) {
    if (label && !list.some(b => b.label === label)) list.push({ label, color: 'gray' });
  }
  return list;
});

const toggleBadge = (badgeLabel) => {
  if (props.disabled) return;
  const newBadges = [...props.modelValue];
  const index = newBadges.indexOf(badgeLabel);
  if (index === -1) {
    newBadges.push(badgeLabel);
  } else {
    newBadges.splice(index, 1);
  }
  emit('update:modelValue', newBadges);
};

const isSelected = (badgeLabel) => props.modelValue.includes(badgeLabel);

const getVariant = (badgeLabel) => getBadgeVariant(badgeLabel, workflow.config);
</script>

<template>
  <div class="flex flex-wrap gap-2" :class="{ 'opacity-50 cursor-not-allowed': disabled }">
    <wa-badge
      v-for="badge in availableBadges"
      :key="badge.label"
      @click="toggleBadge(badge.label)"
      :class="{ 'cursor-pointer': !disabled, 'pointer-events-none': disabled }"
      pill
      :variant="getVariant(badge.label)"
      :appearance="isSelected(badge.label) ? 'filled-outlined' : 'outlined'"
    >
      {{ badge.label }}
    </wa-badge>
  </div>
</template>

<style scoped>
.flex { display: flex; }
.flex-wrap { flex-wrap: wrap; }
.gap-2 { gap: 0.5rem; }
.opacity-50 { opacity: 0.5; }
.cursor-not-allowed { cursor: not-allowed; }
.cursor-pointer { cursor: pointer; }
.pointer-events-none { pointer-events: none; }
</style>
