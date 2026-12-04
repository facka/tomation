<script setup>
const steps = [
  { html: 'Install and open the <a href="https://chromewebstore.google.com/detail/plinecpdmbklpddinihlmcempieeehch?utm_source=gh-page" class="font-medium text-emerald-300 hover:text-emerald-200 underline focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300">Tomation Chrome Extension</a>' },
  { html: 'Visit this page — examples auto-load' },
  { html: 'Open one of the examples apps' },
  { html: 'Select a test from the list in the extension sidepanel and click <strong class="text-white">Run</strong>' }
];
</script>

<template>
  <div>
    <p class="mt-2 text-sm text-slate-300">Follow these steps to run the examples with the Tomation Chrome Extension:</p>
    <ol class="mt-5 space-y-3 text-sm text-slate-200">
      <li v-for="(step, index) in steps" :key="index" class="flex items-start gap-3">
        <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-500/20 text-xs font-bold text-emerald-300">{{ index + 1 }}</span>
        <span v-html="step.html"></span>
      </li>
    </ol>
    <p class="mt-5 flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-slate-300">
      <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 shrink-0 text-amber-300" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.168 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 10 5zm0 8a1 1 0 1 0 0-2 1 1 0 0 0 0 2z" clip-rule="evenodd"/></svg>
      <span><strong class="text-amber-200">Note:</strong> Custom projects require compiling TypeScript before loading tests.</span>
    </p>
  </div>
</template>
