import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';

let server;
let buildElementChain;

before(async () => {
  server = await createServer({ server: { middlewareMode: true }, logLevel: 'silent' });
  ({ buildElementChain } = await server.ssrLoadModule('/src/logic/elementChain.ts'));
});

after(async () => {
  if (server) await server.close();
});

test('component chains include roots and their ancestors in order', () => {
  const elements = {
    outer: { tag: 'section', label: 'Outer', where: { id: 'outer-id' } },
    root: { tag: 'div', label: 'Component root', childOf: 'outer-id' },
    inner: { tag: 'div', label: 'Inner', scopeRoot: 'root' },
    target: { tag: 'button', label: 'Button', childOf: 'inner' },
  };
  const chain = buildElementChain('target', elements);
  assert.deepEqual(chain.map((node) => node.key), ['target', 'inner', 'root', 'outer']);
  assert.deepEqual(chain.map((node) => node.label), ['Button', 'Inner', 'Component root', 'Outer']);
  assert.deepEqual(chain.map((node) => node.isSelf), [true, false, false, false]);
  assert.equal(chain[2].descriptor, elements.root);
});

test('a direct component root resolves by id, preferring a matching key', () => {
  const elements = {
    idMatch: { tag: 'div', where: { id: 'root' } },
    root: { tag: 'section', label: 'Key match' },
    target: { tag: 'button', scopeRoot: 'root' },
  };
  assert.equal(buildElementChain('target', elements)[1].key, 'root');
  delete elements.root;
  assert.equal(buildElementChain('target', elements)[1].key, 'idMatch');
});

test('component parent chains stop at missing parents and cycles', () => {
  const missing = buildElementChain('target', {
    target: { tag: 'button', scopeRoot: 'missing' },
  });
  assert.deepEqual(missing.map((node) => node.key), ['target', 'missing']);
  assert.equal(missing[1].descriptor, null);

  const cycle = buildElementChain('target', {
    target: { tag: 'button', scopeRoot: 'root' },
    root: { tag: 'div', childOf: 'target-id' },
    alias: { tag: 'div', where: { id: 'target-id' }, scopeRoot: 'root' },
  });
  assert.deepEqual(cycle.map((node) => node.key), ['target', 'root', 'alias']);
});

test('element details render the component parent chain and failed parent', async () => {
  globalThis.chrome = {};
  const { default: ElementInfoCard } = await server.ssrLoadModule('/src/components/ElementInfoCard.vue');
  const app = createSSRApp({
    render: () => h(ElementInfoCard, {
      elementKey: 'target',
      pageElements: {
        outer: { tag: 'section', label: 'Outer parent' },
        root: { tag: 'div', label: 'Component root', childOf: 'outer' },
        target: { tag: 'button', label: 'Target', scopeRoot: 'root' },
      },
      parentResolution: { resolved: false, key: 'root' },
    }),
  });
  app.component('font-awesome-icon', { render: () => null });
  const html = await renderToString(app);
  assert.match(html, /Parent chain/);
  assert.match(html, /Component root/);
  assert.match(html, /Outer parent/);
  assert.ok(html.indexOf('Component root') < html.indexOf('Outer parent'));
  assert.match(html, /could not be located/);
});
