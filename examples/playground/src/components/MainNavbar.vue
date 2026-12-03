<script setup>
import { ref } from 'vue';

const props = defineProps({
  base: { type: String, default: './' },
  current: { type: String, default: '' }
});
const menuOpen = ref(false);
const docsActive = props.current === 'docs';
const examplesActive = props.current === 'examples';
const activeClass = 'text-emerald-300 hover:text-emerald-200';
const idleClass = 'text-slate-300 hover:text-emerald-300';
</script>

<template>
  <div class="contents">
    <nav aria-label="Main navigation" class="sticky top-0 z-40 flex items-center justify-between border-b border-slate-700/70 bg-slate-900/80 px-4 py-3 backdrop-blur sm:px-6 lg:px-8">
      <a :href="`${base}index.html`" class="flex items-center gap-2 rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900">
        <svg role="img" aria-label="Tomation logo" width="28" height="28" viewBox="0 0 28 28" xmlns="http://www.w3.org/2000/svg">
          <rect width="28" height="28" rx="6" fill="#6B46C1" />
          <text x="14" y="20" text-anchor="middle" fill="white" font-family="Sora, sans-serif" font-size="16" font-weight="700">T</text>
        </svg>
        <span class="font-bold text-white">Tomation</span>
      </a>
      <div class="hidden items-center gap-4 sm:flex">
        <a :href="`${base}docs.html`" :aria-current="docsActive ? 'page' : undefined" :class="[docsActive ? activeClass : idleClass, 'min-h-[44px] min-w-[44px] flex items-center justify-center rounded-md px-3 py-2 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900']">Docs</a>
        <a :href="`${base}playground.html`" :aria-current="examplesActive ? 'page' : undefined" :class="[examplesActive ? activeClass : idleClass, 'min-h-[44px] min-w-[44px] flex items-center justify-center rounded-md px-3 py-2 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900']">Examples</a>
      </div>
      <div class="flex items-center gap-3">
        <a href="https://chromewebstore.google.com/detail/plinecpdmbklpddinihlmcempieeehch?utm_source=gh-page" class="hidden min-h-[44px] items-center justify-center rounded-md px-2 py-2 text-xs font-medium text-slate-300 transition hover:text-emerald-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 sm:inline-flex">Chrome Extension</a>
        <a href="https://github.com/facka/tomation" aria-label="GitHub" class="hidden min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-slate-300 transition hover:text-emerald-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 sm:inline-flex">
          <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.477 2 2 6.477 2 12c0 4.42 2.865 8.17 6.839 9.49.5.092.682-.217.682-.482 0-.237-.009-.866-.013-1.7-2.782.604-3.369-1.34-3.369-1.34-.454-1.156-1.11-1.463-1.11-1.463-.908-.62.069-.608.069-.608 1.003.07 1.531 1.03 1.531 1.03.892 1.529 2.341 1.087 2.91.831.092-.646.35-1.086.636-1.336-2.22-.253-4.555-1.11-4.555-4.943 0-1.091.39-1.984 1.029-2.683-.103-.253-.446-1.27.098-2.647 0 0 .84-.269 2.75 1.025A9.578 9.578 0 0 1 12 6.836a9.59 9.59 0 0 1 2.504.337c1.909-1.294 2.747-1.025 2.747-1.025.546 1.377.203 2.394.1 2.647.64.699 1.028 1.592 1.028 2.683 0 3.842-2.339 4.687-4.566 4.935.359.309.678.919.678 1.852 0 1.336-.012 2.415-.012 2.743 0 .267.18.579.688.481C19.138 20.167 22 16.418 22 12c0-5.523-4.477-10-10-10z" /></svg>
        </a>
        <button type="button" aria-label="Open menu" :aria-expanded="menuOpen" class="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-slate-300 transition hover:text-emerald-300 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900 sm:hidden" @click="menuOpen = !menuOpen">
          <svg xmlns="http://www.w3.org/2000/svg" class="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16" /></svg>
        </button>
      </div>
    </nav>
    <div v-if="menuOpen" class="border-b border-slate-700/70 bg-slate-900/95 px-4 py-3 backdrop-blur sm:hidden">
      <div class="space-y-2">
        <a :href="`${base}docs.html`" class="block rounded-md px-3 py-2 text-sm font-medium text-slate-300 transition hover:bg-slate-800/50 hover:text-emerald-300">Docs</a>
        <a :href="`${base}playground.html`" class="block rounded-md px-3 py-2 text-sm font-medium text-slate-300 transition hover:bg-slate-800/50 hover:text-emerald-300">Examples</a>
        <a href="https://chromewebstore.google.com/detail/plinecpdmbklpddinihlmcempieeehch?utm_source=gh-page" class="block rounded-md px-3 py-2 text-xs font-medium text-slate-300 transition hover:bg-slate-800/50 hover:text-emerald-300">Chrome Extension</a>
        <a href="https://github.com/facka/tomation" class="block rounded-md px-3 py-2 text-xs font-medium text-slate-300 transition hover:bg-slate-800/50 hover:text-emerald-300">GitHub</a>
      </div>
    </div>
  </div>
</template>
