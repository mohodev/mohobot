import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createMemoryHistory, createRouter } from "vue-router";
import {
  NOT_FOUND_ROUTE_NAME,
  NOT_FOUND_ROUTE_PATH,
  PLUGIN_VIEW_ROUTE_NAME,
  PLUGIN_VIEW_ROUTE_PATH,
} from "../src/router/routeConstants.mjs";

const read = (rel) => readFile(new URL(rel, import.meta.url), "utf8");
const stub = { template: "<div />" };

// Mirror the real nesting: catch-all and plugin-view are children of the
// auth-gated MainRoutes shell, alongside the public auth/chatbox routes.
function buildRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/main",
        meta: { requiresAuth: true },
        component: stub,
        children: [
          { name: "Welcome", path: "/welcome", component: stub },
          { name: "Settings", path: "/settings", component: stub },
          {
            name: PLUGIN_VIEW_ROUTE_NAME,
            path: PLUGIN_VIEW_ROUTE_PATH,
            component: stub,
            props: true,
          },
          {
            name: NOT_FOUND_ROUTE_NAME,
            path: NOT_FOUND_ROUTE_PATH,
            component: stub,
          },
        ],
      },
      {
        path: "/auth",
        component: stub,
        children: [{ name: "Login", path: "/auth/login", component: stub }],
      },
      {
        path: "/chatbox",
        component: stub,
        children: [
          { name: "ChatBoxDetail", path: "/chatbox/:conversationId", component: stub },
        ],
      },
    ],
  });
}

test("plugin-view route resolves sidebar links with decoded params", () => {
  const router = buildRouter();
  const resolved = router.resolve("/plugin-view/my%20plugin/demo-page");
  assert.equal(resolved.name, PLUGIN_VIEW_ROUTE_NAME);
  assert.deepEqual(resolved.params, {
    pluginId: "my plugin",
    viewName: "demo-page",
  });
  assert.ok(resolved.matched.some((r) => r.meta.requiresAuth));
});

test("unknown paths hit the catch-all instead of matching nothing", () => {
  const router = buildRouter();
  for (const path of [
    "/no-such-page",
    "/deeply/nested/typo",
    "/plugin-view",
    "/plugin-view/only-plugin",
    "/plugin-view/a/b/extra",
    "/auth/no-such-page",
    "/chatbox/a/b",
  ]) {
    const resolved = router.resolve(path);
    assert.equal(resolved.name, NOT_FOUND_ROUTE_NAME, path);
    assert.ok(resolved.matched.length > 0, path);
  }
});

test("catch-all does not swallow concrete routes", () => {
  const router = buildRouter();
  assert.equal(router.resolve("/welcome").name, "Welcome");
  assert.equal(router.resolve("/settings").name, "Settings");
  assert.equal(router.resolve("/auth/login").name, "Login");
  assert.equal(router.resolve("/chatbox/abc").name, "ChatBoxDetail");
});

test("MainRoutes wires plugin-view and a last-position catch-all", async () => {
  const source = await read("../src/router/MainRoutes.ts");
  assert.match(source, /name: PLUGIN_VIEW_ROUTE_NAME,\s+path: PLUGIN_VIEW_ROUTE_PATH/);
  assert.match(source, /import\('@\/views\/PluginViewPage\.vue'\)/);
  assert.match(source, /name: NOT_FOUND_ROUTE_NAME,\s+path: NOT_FOUND_ROUTE_PATH/);
  assert.match(source, /import\('@\/views\/NotFoundPage\.vue'\)/);
  // Catch-all stays after every concrete child route.
  assert.ok(
    source.indexOf("path: NOT_FOUND_ROUTE_PATH") >
      source.indexOf("path: '/settings'"),
  );
  assert.ok(
    source.indexOf("path: NOT_FOUND_ROUTE_PATH") >
      source.indexOf("path: PLUGIN_VIEW_ROUTE_PATH"),
  );
});

test("PluginViewPage renders PluginViewFrame with route params", async () => {
  const source = await read("../src/views/PluginViewPage.vue");
  assert.match(source, /PluginViewFrame/);
  assert.match(source, /:plugin-id="pluginId"/);
  assert.match(source, /:view-name="viewName"/);
});

test("FullLayout treats plugin-view as a fullscreen route", async () => {
  const source = await read("../src/layouts/full/FullLayout.vue");
  assert.match(source, /route\.path\.startsWith\("\/plugin-view\/"\)/);
  assert.doesNotMatch(source, /isPluginViewRoute = computed\(\(\) => false\)/);
});

test("NotFoundPage shows the attempted path and a way home", async () => {
  const source = await read("../src/views/NotFoundPage.vue");
  assert.match(source, /404/);
  assert.match(source, /route\.fullPath/);
  assert.match(source, /to="\/welcome"/);
  for (const locale of ["en-US", "zh-CN", "ja-JP", "ru-RU"]) {
    const nav = JSON.parse(
      (await read(`../src/i18n/locales/${locale}/core/navigation.json`)).replace(
        /^\uFEFF/,
        "",
      ),
    );
    assert.ok(nav.notFoundPage?.title, locale);
    assert.ok(nav.notFoundPage?.description, locale);
    assert.ok(nav.notFoundPage?.backHome, locale);
  }
});
