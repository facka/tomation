<script setup>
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
</script>

<template>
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
  </nav>
</template>
