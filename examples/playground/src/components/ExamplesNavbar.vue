<script setup>
import { onMounted, onBeforeUnmount, ref } from 'vue';
import HowToRunSteps from './HowToRunSteps.vue';

const props = defineProps({
  base: { type: String, default: '../' },
  current: { type: String, default: '' }
});

const links = [
  { id: 'examples', label: 'Playground', href: 'playground.html' },
  { id: 'login', label: 'Login', href: 'login/index.html' },
  { id: 'todo', label: 'Todo', href: 'todo/index.html' },
  { id: 'navigation', label: 'Navigation', href: 'navigation/index.html' },
  { id: 'user-form', label: 'User Form', href: 'user-form/index.html' },
  { id: 'tables', label: 'Orders Table', href: 'tables/index.html' },
  { id: 'network', label: 'Network', href: 'network/index.html' }
];

const showHowToRun = props.current !== 'examples';
const open = ref(false);
const onKeydown = (event) => {
  if (event.key === 'Escape') open.value = false;
};
onMounted(() => document.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div class="contents">
    <nav aria-label="Examples navigation" class="sticky top-[60px] z-30 flex items-center gap-1 overflow-x-auto border-b border-slate-700/70 bg-slate-900/80 px-4 py-2 backdrop-blur sm:px-6 lg:px-8">
      <a
        v-for="link in links"
        :key="link.id"
        :href="`${props.base}${link.href}`"
        :aria-current="props.current === link.id ? 'page' : undefined"
        :class="[
          'min-h-[44px] flex shrink-0 items-center px-3 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950',
          props.current === link.id ? 'border-b-2 border-emerald-400 text-emerald-300' : 'text-slate-400 hover:text-slate-200'
        ]"
      >{{ link.label }}</a>
      <button
        v-if="showHowToRun"
        type="button"
        aria-haspopup="dialog"
        class="ml-auto min-h-[44px] flex shrink-0 items-center px-3 text-sm font-medium text-emerald-300 underline transition hover:text-emerald-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
        @click="open = true"
      >How to run?</button>
    </nav>
    <div
      v-if="open"
      class="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
      @click.self="open = false"
    >
      <div role="dialog" aria-modal="true" aria-labelledby="how-to-run-title" class="max-h-full w-full max-w-xl overflow-y-auto rounded-2xl border border-slate-700/70 bg-slate-900 p-6 shadow-2xl sm:p-8">
        <div class="flex items-start justify-between gap-4">
          <h2 id="how-to-run-title" class="text-2xl font-bold tracking-tight text-white">How to Run</h2>
          <button type="button" aria-label="Close" class="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-slate-400 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300" @click="open = false">✕</button>
        </div>
        <HowToRunSteps />
      </div>
    </div>
  </div>
</template>
