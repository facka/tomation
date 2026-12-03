import { createSSRApp } from 'vue';
import { navbarComponents } from './navbars.js';

// Navbars are prerendered at build time; this only hydrates them.
document.querySelectorAll('[data-vue-navbar]').forEach((container) => {
  const component = navbarComponents[container.dataset.vueNavbar];
  if (!component) return;

  createSSRApp(component, {
    base: container.dataset.base,
    current: container.dataset.current
  }).mount(container);
});
