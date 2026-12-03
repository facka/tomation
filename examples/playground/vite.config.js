import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vue from '@vitejs/plugin-vue';
import { createServer, defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

function findHtmlEntries(directory, relativeDirectory = '') {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relativePath = path.posix.join(relativeDirectory, entry.name);
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return ['dist', 'node_modules', 'src'].includes(entry.name) && !relativeDirectory
        ? []
        : findHtmlEntries(absolutePath, relativePath);
    }
    return entry.isFile() && entry.name.endsWith('.html') ? [relativePath] : [];
  });
}

const NAVBAR_PLACEHOLDER = /<div class="contents" data-vue-navbar="(\w+)" data-base="([^"]*)" data-current="([^"]*)"><\/div>/g;

function prerenderNavbarsPlugin() {
  let ssrServer;
  let ownsServer = false;

  async function getRenderer() {
    if (!ssrServer) {
      ssrServer = await createServer({
        root,
        configFile: false,
        plugins: [vue()],
        appType: 'custom',
        logLevel: 'error',
        server: { middlewareMode: true, watch: null, ws: false },
        optimizeDeps: { noDiscovery: true, include: [] }
      });
      ownsServer = true;
    }
    return (await ssrServer.ssrLoadModule('/src/render.js')).renderNavbar;
  }

  return {
    name: 'tomation-playground-prerender-navbars',
    configureServer(server) {
      ssrServer = server;
    },
    async closeBundle() {
      if (ownsServer) await ssrServer.close();
    },
    transformIndexHtml: {
      order: 'pre',
      async handler(html) {
        const renderNavbar = await getRenderer();
        const matches = [...html.matchAll(NAVBAR_PLACEHOLDER)];
        const rendered = await Promise.all(matches.map(([, type, base, current]) => renderNavbar(type, { base, current })));
        let index = 0;
        html = html.replace(NAVBAR_PLACEHOLDER, (match) => match.replace('></div>', `>${rendered[index++]}</div>`));

        return {
          html,
          tags: [{ tag: 'script', attrs: { type: 'module', src: '/src/main.js' }, injectTo: 'body' }]
        };
      }
    }
  };
}

export default defineConfig({
  root,
  base: './',
  plugins: [vue(), prerenderNavbarsPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      input: findHtmlEntries(root).map((entry) => path.resolve(root, entry))
    }
  }
});
