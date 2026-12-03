import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { navbarComponents } from './navbars.js';

export function renderNavbar(type, props) {
  return renderToString(createSSRApp(navbarComponents[type], props));
}
