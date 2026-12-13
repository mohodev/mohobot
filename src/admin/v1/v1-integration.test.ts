import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNullLogger, clearSecrets } from "../../core/logger.js";
import { LogBuffer } from "../../core/log-buffer.js";
import { MemoryStorage } from "../../storage/memory.js";
import { AdminServer } from "../server.js";

/**
 * Full-chain v1 integration smoke: setup -> login (real token) ->
 * session calls into personas/providers/config/bots/stats/logs ->
 * confirmation-nonce write -> API-key scope auth -> 404 envelope.
 * Also pins the envelope contract both ways: domains returning bare
 * data (personas/providers) get wrapped once, domains returning their
 * own envelope (config/bots) are not double-wrapped.
 */
describe("v1 integration (AdminServer full chain)", () => {
  let root: string;
  let storage: MemoryStorage;
  let server: AdminServer;
  let base: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "mohobot-v1-integration-"));
    await fs.mkdir(path.join(root, "webui"), { recursive: true });
    await fs.writeFile(path.join(root, "webui", "index.html"), "<h1>console</h1>");
    clearSecrets();
    storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const logs = new LogBuffer({ capacity: 50 });
    logs.write({ level: "info", bindings: { component: "runtime" }, message: "boot complete" });
    server = new AdminServer({
      rootDir: root,
      host: "127.0.0.1",
      port: 0,
      token: "",
      logger: createNullLogger(),
      storage,
      logs,
      snapshots: () => [{
        id: "main", name: "Main Bot", running: true, adapter: "discord",
        gateway: { connected: true, reconnects: 0 }, sessions: 1, plugins: [],
      } as never],
    });
    await server.start();
    base = "http://127.0.0.1:" + server.port;
  });

  afterEach(async () => {
    await server.stop();
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function req(method: string, pathname: string, options: {
    token?: string; body?: unknown; confirmation?: string;
  } = {}) {
    const headers: Record<string, string> = {};
    if (options.token) headers.authorization = "Bearer " + options.token;
    if (options.confirmation) headers["x-admin-confirmation"] = options.confirmation;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const res = await fetch(base + pathname, { method, headers, body });
    const text = await res.text();
    let data: Record<string, any> = {};
    try { data = JSON.parse(text) as Record<string, any>; } catch { /* binary */ }
    return { status: res.status, data, text };
  }

  async function confirmation(token: string, method: string, pathname: string, body: unknown): Promise<string> {
    const r = await req("POST", "/api/confirmations", { token, body: { method, path: pathname, body } });
    expect(r.status).toBe(201);
    return r.data.confirmation.nonce as string;
  }

  /** Setup (public) then login (public) and return the login token. */
  async function setupAndLogin(): Promise<{ token: string; masterToken: string }> {
    const status = await req("GET", "/api/v1/auth/setup-status");
    expect(status.status).toBe(200);
    expect(status.data).toMatchObject({ status: "ok", data: { initialized: false, setup_required: true } });

    const setup = await req("POST", "/api/v1/auth/setup", {
      body: { username: "owner", password: "correct horse battery", confirm_password: "correct horse battery" },
    });
    expect(setup.status).toBe(201);
    expect(setup.data.status).toBe("ok");
    expect(typeof setup.data.data.token).toBe("string");
    expect(typeof setup.data.data.masterToken).toBe("string");

    const again = await req("POST", "/api/v1/auth/setup", {
      body: { username: "second", password: "correct horse battery" },
    });
    expect(again.status).toBe(409);
    expect(again.data).toMatchObject({ status: "error", data: {} });

    // The new master token was hot-swapped in: bootstrap exchange works
    // without a restart (onSetupInitialized wiring).
    const bootstrap = await fetch(base + "/api/auth/bootstrap/session", {
      method: "POST",
      headers: { "x-admin-token": setup.data.data.masterToken },
    });
    expect(bootstrap.status).toBe(201);

    const badLogin = await req("POST", "/api/v1/auth/login", {
      body: { username: "owner", password: "wrong password here" },
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.data).toMatchObject({ status: "error", data: {} });

    const login = await req("POST", "/api/v1/auth/login", {
      body: { username: "owner", password: "correct horse battery" },
    });
    expect(login.status).toBe(201);
    expect(login.data.status).toBe("ok");
    expect(typeof login.data.data.token).toBe("string");
    expect(login.data.data.username).toBe("owner");
    return { token: login.data.data.token, masterToken: setup.data.data.masterToken };
  }

  it("setup -> login -> session reads across domains, single envelope", async () => {
    const { token } = await setupAndLogin();

    const me = await req("GET", "/api/v1/auth/me", { token });
    expect(me.status).toBe(200);
    expect(me.data.data.username).toBe("owner");

    const personas = await req("GET", "/api/v1/personas", { token });
    expect(personas.status).toBe(200);
    expect(personas.data.status).toBe("ok");
    expect(Array.isArray(personas.data.data)).toBe(true);

    const providers = await req("GET", "/api/v1/providers", { token });
    expect(providers.status).toBe(200);
    expect(providers.data.status).toBe("ok");
    expect(Array.isArray(providers.data.data.providers)).toBe(true);
    expect(providers.data.data.status).toBeUndefined();

    const config = await req("GET", "/api/v1/system-config", { token });
    expect(config.status).toBe(200);
    expect(config.data.status).toBe("ok");
    expect(config.data.data.config).toBeTypeOf("object");
    expect(config.data.data.status).toBeUndefined();

    const bots = await req("GET", "/api/v1/bots", { token });
    expect(bots.status).toBe(200);
    expect(bots.data.data.bots[0].id).toBe("main");
    expect(bots.data.data.status).toBeUndefined();

    const stats = await req("GET", "/api/v1/stats/version", { token });
    expect(stats.status).toBe(200);
    expect(typeof stats.data.data.version).toBe("string");

    const logs = await req("GET", "/api/v1/logs/history", { token });
    expect(logs.status).toBe(200);
    expect(JSON.stringify(logs.data)).toContain("boot complete");

    const anon = await req("GET", "/api/v1/personas");
    expect(anon.status).toBe(401);
    expect(anon.data).toMatchObject({ status: "error", data: {} });
  });

  it("write operations require and consume a confirmation nonce", async () => {
    const { token } = await setupAndLogin();
    const body = {
      persona_id: "alice",
      system_prompt: "You are a helpful test persona with a sufficiently long prompt.",
    };
    const noNonce = await req("POST", "/api/v1/personas", { token, body });
    expect(noNonce.status).toBe(409);
    expect(noNonce.data).toMatchObject({ status: "error", message: "confirmation required" });

    const nonce = await confirmation(token, "POST", "/api/v1/personas", body);
    const created = await req("POST", "/api/v1/personas", { token, body, confirmation: nonce });
    expect(created.status).toBe(201);
    expect(created.data.data.persona_id).toBe("alice");

    const replay = await req("POST", "/api/v1/personas", { token, body, confirmation: nonce });
    expect(replay.status).toBe(409);

    const list = await req("GET", "/api/v1/personas", { token });
    expect(list.data.data.map((p: any) => p.persona_id)).toContain("alice");
  });

  it("api keys authenticate by scope and cannot manage accounts or keys", async () => {
    const { token } = await setupAndLogin();

    const createBody = { name: "integration", scopes: ["persona"] };
    const nonce = await confirmation(token, "POST", "/api/v1/api-keys", createBody);
    const created = await req("POST", "/api/v1/api-keys", { token, body: createBody, confirmation: nonce });
    expect(created.status).toBe(201);
    const apiKey = created.data.data.api_key as string;
    expect(apiKey.startsWith("moho_sk_")).toBe(true);

    const personas = await req("GET", "/api/v1/personas", { token: apiKey });
    expect(personas.status).toBe(200);
    expect(personas.data.status).toBe("ok");

    const providers = await req("GET", "/api/v1/providers", { token: apiKey });
    expect(providers.status).toBe(403);
    expect(providers.data).toMatchObject({ status: "error", data: {} });

    const keys = await req("GET", "/api/v1/api-keys", { token: apiKey });
    expect(keys.status).toBe(403);
    const account = await req("GET", "/api/v1/auth/account", { token: apiKey });
    expect(account.status).toBe(403);
    const me = await req("GET", "/api/v1/auth/me", { token: apiKey });
    expect(me.status).toBe(403);

    const legacy = await req("GET", "/api/status", { token: apiKey });
    expect(legacy.status).toBe(401);

    const bogus = await req("GET", "/api/v1/personas", { token: "moho_sk_not-a-real-key" });
    expect(bogus.status).toBe(401);

    const bareBody = { name: "bare" };
    const bareNonce = await confirmation(token, "POST", "/api/v1/api-keys", bareBody);
    const bare = await req("POST", "/api/v1/api-keys", { token, body: bareBody, confirmation: bareNonce });
    expect(bare.status).toBe(201);
    const denied = await req("GET", "/api/v1/personas", { token: bare.data.data.api_key });
    expect(denied.status).toBe(403);
  });

  it("api key read/write access: read keys cannot write, write and legacy keys can", async () => {
    const { token } = await setupAndLogin();
    async function makeKey(body: Record<string, unknown>) {
      const nonce = await confirmation(token, "POST", "/api/v1/api-keys", body);
      const created = await req("POST", "/api/v1/api-keys", { token, body, confirmation: nonce });
      expect(created.status).toBe(201);
      return created.data.data;
    }

    // Default access is read: reads pass, writes and confirmation
    // issuance for a write target are 403.
    const readKey = await makeKey({ name: "reader", scopes: ["persona"] });
    expect(readKey).toMatchObject({ access: "read", legacy: false });
    const readList = await req("GET", "/api/v1/personas", { token: readKey.api_key });
    expect(readList.status).toBe(200);
    const personaBody = {
      persona_id: "read-key-attempt",
      system_prompt: "You are a helpful test persona with a sufficiently long prompt.",
    };
    const readWrite = await req("POST", "/api/v1/personas", { token: readKey.api_key, body: personaBody });
    expect(readWrite.status).toBe(403);
    const readNonce = await req("POST", "/api/confirmations", {
      token: readKey.api_key,
      body: { method: "POST", path: "/api/v1/personas", body: personaBody },
    });
    expect(readNonce.status).toBe(403);

    // Explicit write access: confirmation issuance + write succeed.
    const writeKey = await makeKey({ name: "writer", scopes: ["persona"], access: "write" });
    expect(writeKey).toMatchObject({ access: "write", legacy: false });
    const writeNonce = await confirmation(writeKey.api_key, "POST", "/api/v1/personas", personaBody);
    const written = await req("POST", "/api/v1/personas", {
      token: writeKey.api_key, body: personaBody, confirmation: writeNonce,
    });
    expect(written.status).toBe(201);

    // Invalid access is rejected at creation.
    const badBody = { name: "bad", scopes: ["persona"], access: "admin" };
    const badNonce = await confirmation(token, "POST", "/api/v1/api-keys", badBody);
    const bad = await req("POST", "/api/v1/api-keys", { token, body: badBody, confirmation: badNonce });
    expect(bad.status).toBe(400);

    // Legacy compatibility: a pre-split key (access NULL in the db)
    // keeps write behaviour and is flagged legacy in the listing.
    const legacyKey = await makeKey({ name: "legacy", scopes: ["persona"] });
    const Database = (await import("better-sqlite3")).default;
    const db = new Database(path.join(root, "data", "api-keys.db"));
    try {
      db.prepare("UPDATE api_keys SET access = NULL WHERE id = ?").run(legacyKey.key_id);
    } finally {
      db.close();
    }
    const legacyBody = {
      persona_id: "legacy-key-write",
      system_prompt: "You are a helpful test persona with a sufficiently long prompt.",
    };
    const legacyNonce = await confirmation(legacyKey.api_key, "POST", "/api/v1/personas", legacyBody);
    const legacyWritten = await req("POST", "/api/v1/personas", {
      token: legacyKey.api_key, body: legacyBody, confirmation: legacyNonce,
    });
    expect(legacyWritten.status).toBe(201);
    const keys = await req("GET", "/api/v1/api-keys", { token });
    const legacyListed = keys.data.data.find((k: any) => k.key_id === legacyKey.key_id);
    expect(legacyListed).toMatchObject({ access: "write", legacy: true });
    const readListed = keys.data.data.find((k: any) => k.key_id === readKey.key_id);
    expect(readListed).toMatchObject({ access: "read", legacy: false });
  });

  it("knowledge/chat/plugins/misc domains: read + confirmation write", async () => {
    const { token } = await setupAndLogin();

    // knowledge: store wired through deps.knowledge/storage.
    const kbList = await req("GET", "/api/v1/knowledge-bases", { token });
    expect(kbList.status).toBe(200);
    expect(kbList.data.status).toBe("ok");
    const kbBody = { kb_name: "integration-kb", description: "wire2 smoke" };
    const kbNoNonce = await req("POST", "/api/v1/knowledge-bases", { token, body: kbBody });
    expect(kbNoNonce.status).toBe(409);
    const kbNonce = await confirmation(token, "POST", "/api/v1/knowledge-bases", kbBody);
    const kbCreated = await req("POST", "/api/v1/knowledge-bases", {
      token, body: kbBody, confirmation: kbNonce,
    });
    expect(kbCreated.status).toBe(201);
    expect(kbCreated.data.data.kb_name).toBe("integration-kb");
    const kbAfter = await req("GET", "/api/v1/knowledge-bases", { token });
    expect(JSON.stringify(kbAfter.data)).toContain("integration-kb");

    // chat: ChatStore under dataDir; batch-delete is the confirmation write.
    const sessions = await req("GET", "/api/v1/chat/sessions", { token });
    expect(sessions.status).toBe(200);
    expect(sessions.data.status).toBe("ok");
    const created = await req("GET", "/api/v1/chat/sessions/new", { token });
    expect(created.status).toBe(200);
    const sessionId = created.data.data.session_id as string;
    expect(typeof sessionId).toBe("string");
    const deleteBody = { session_ids: [sessionId] };
    const deleteNoNonce = await req("POST", "/api/v1/chat/sessions/batch-delete", {
      token, body: deleteBody,
    });
    expect(deleteNoNonce.status).toBe(409);
    const deleteNonce = await confirmation(
      token, "POST", "/api/v1/chat/sessions/batch-delete", deleteBody,
    );
    const deleted = await req("POST", "/api/v1/chat/sessions/batch-delete", {
      token, body: deleteBody, confirmation: deleteNonce,
    });
    expect(deleted.status).toBe(200);
    expect(deleted.data.data.deleted_count ?? deleted.data.data.deleted).toBe(1);
    // chat configs are wired to the config-profiles store.
    const chatConfigs = await req("GET", "/api/v1/chat/configs", { token });
    expect(chatConfigs.status).toBe(200);
    expect(JSON.stringify(chatConfigs.data)).toContain("default");

    // conversations + mcp reads (storage/chatlog + config-store wiring).
    const conversations = await req("GET", "/api/v1/conversations", { token });
    expect(conversations.status).toBe(200);
    expect(conversations.data.status).toBe("ok");
    const mcpServers = await req("GET", "/api/v1/mcp/servers", { token });
    expect(mcpServers.status).toBe(200);
    expect(mcpServers.data.status).toBe("ok");

    // plugins: disk scan + config-store deny list persistence.
    await fs.mkdir(path.join(root, "plugins", "demo"), { recursive: true });
    await fs.writeFile(
      path.join(root, "plugins", "demo", "plugin.json"),
      JSON.stringify({ name: "demo", version: "1.0.0", description: "Demo", enabled: true }),
    );
    const plugins = await req("GET", "/api/v1/plugins", { token });
    expect(plugins.status).toBe(200);
    expect(JSON.stringify(plugins.data)).toContain("demo");
    const disableBody = { plugin_id: "demo", enabled: false };
    const disableNoNonce = await req("PATCH", "/api/v1/plugins/enabled", {
      token, body: disableBody,
    });
    expect(disableNoNonce.status).toBe(409);
    const disableNonce = await confirmation(token, "PATCH", "/api/v1/plugins/enabled", disableBody);
    const disabled = await req("PATCH", "/api/v1/plugins/enabled", {
      token, body: disableBody, confirmation: disableNonce,
    });
    expect(disabled.status).toBe(200);
    expect(disabled.data.data.persisted).toBe(true);

    // misc: cron jobs backed by the server-owned FutureTaskStore.
    const jobs = await req("GET", "/api/v1/cron/jobs", { token });
    expect(jobs.status).toBe(200);
    expect(jobs.data.status).toBe("ok");
    const jobBody = {
      name: "integration-tick",
      run_once: true,
      run_at: new Date(Date.now() + 3_600_000).toISOString(),
      payload: { type: "world.tick", botId: "main" },
    };
    const jobNoNonce = await req("POST", "/api/v1/cron/jobs", { token, body: jobBody });
    expect(jobNoNonce.status).toBe(409);
    const jobNonce = await confirmation(token, "POST", "/api/v1/cron/jobs", jobBody);
    const jobCreated = await req("POST", "/api/v1/cron/jobs", {
      token, body: jobBody, confirmation: jobNonce,
    });
    expect(jobCreated.status).toBe(201);
    expect(jobCreated.data.data.future_task_id).toBeTruthy();
    const jobsAfter = await req("GET", "/api/v1/cron/jobs", { token });
    expect(JSON.stringify(jobsAfter.data)).toContain("integration-tick");
    const commands = await req("GET", "/api/v1/commands", { token });
    expect(commands.status).toBe(200);
    expect(commands.data.status).toBe("ok");
  });

  it("api keys get scope-gated confirmation nonces for v1 writes, audited by key id", async () => {
    const { token } = await setupAndLogin();

    async function createKey(name: string, scopes: string[]): Promise<string> {
      const body = { name, scopes, access: "write" };
      const nonce = await confirmation(token, "POST", "/api/v1/api-keys", body);
      const created = await req("POST", "/api/v1/api-keys", { token, body, confirmation: nonce });
      expect(created.status).toBe(201);
      return created.data.data.api_key as string;
    }

    const personaKey = await createKey("persona-writer", ["persona"]);
    const body = {
      persona_id: "bob",
      system_prompt: "You are a helpful test persona with a sufficiently long prompt.",
    };
    // Without a nonce the write is still refused for API keys.
    const noNonce = await req("POST", "/api/v1/personas", { token: personaKey, body });
    expect(noNonce.status).toBe(409);
    // The key can obtain a nonce bound to itself for the scoped route.
    const issued = await req("POST", "/api/confirmations", {
      token: personaKey,
      body: { method: "POST", path: "/api/v1/personas", body },
    });
    expect(issued.status).toBe(201);
    const nonce = issued.data.confirmation.nonce as string;
    expect(typeof nonce).toBe("string");
    // Short-lived: well under the 5-minute session TTL.
    expect(issued.data.confirmation.expiresAt).toBeLessThan(Date.now() + 90_000);
    const created = await req("POST", "/api/v1/personas", { token: personaKey, body, confirmation: nonce });
    expect(created.status).toBe(201);
    expect(created.data.data.persona_id).toBe("bob");
    // Single-use: replay is refused.
    const replay = await req("POST", "/api/v1/personas", { token: personaKey, body, confirmation: nonce });
    expect(replay.status).toBe(409);
    // A session cannot spend an API-key nonce (bound to the key principal).
    const issued2 = await req("POST", "/api/confirmations", {
      token: personaKey,
      body: { method: "POST", path: "/api/v1/personas", body: { ...body, persona_id: "carol" } },
    });
    expect(issued2.status).toBe(201);
    const crossSpend = await req("POST", "/api/v1/personas", {
      token,
      body: { ...body, persona_id: "carol" },
      confirmation: issued2.data.confirmation.nonce as string,
    });
    expect(crossSpend.status).toBe(409);

    // Scope gate: a provider-scoped key cannot confirm persona writes,
    // and no key can confirm legacy (non-v1) targets.
    const providerKey = await createKey("provider-only", ["provider"]);
    const wrongScope = await req("POST", "/api/confirmations", {
      token: providerKey,
      body: { method: "POST", path: "/api/v1/personas", body },
    });
    expect(wrongScope.status).toBe(403);
    const legacy = await req("POST", "/api/confirmations", {
      token: personaKey,
      body: { method: "DELETE", path: "/api/ops/sessions/whatever", body: {} },
    });
    expect(legacy.status).toBe(403);
    const bogus = await req("POST", "/api/confirmations", {
      token: "moho_sk_not-a-real-key",
      body: { method: "POST", path: "/api/v1/personas", body },
    });
    expect(bogus.status).toBe(401);

    // Issuance is audited under the apikey principal id.
    const rows = (await storage.query<Record<string, any>>({ prefix: "admin-audit:" })).map((row) => row.value);
    const issuance = rows.filter(
      (row) => String(row.actor).startsWith("apikey:") && String(row.detail).includes("confirmation.issue"),
    );
    expect(issuance.length).toBeGreaterThanOrEqual(2);
    expect(issuance.some((row) => row.outcome === "allowed")).toBe(true);
    expect(issuance.some((row) => row.outcome === "denied")).toBe(true);
  });

  it("logs/live streams real SSE frames and survives client disconnect", async () => {
    const { token } = await setupAndLogin();
    const controller = new AbortController();
    const res = await fetch(base + "/api/v1/logs/live?after=0", {
      headers: { authorization: "Bearer " + token },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + 5_000;
    while (!text.includes("boot complete") && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    expect(text).toContain("id: 1");
    expect(text).toContain("boot complete");
    controller.abort();
    await reader.cancel().catch(() => {});
    // Server is still healthy after the SSE disconnect.
    const history = await req("GET", "/api/v1/logs/history", { token });
    expect(history.status).toBe(200);
  });

  it("unregistered v1 paths return a 404 error envelope", async () => {
    const { token } = await setupAndLogin();
    const missing = await req("GET", "/api/v1/definitely-not-a-route", { token });
    expect(missing.status).toBe(404);
    expect(missing.data).toMatchObject({ status: "error", message: "route not found", data: {} });
    const missingAnon = await req("POST", "/api/v1/nope/nope", { body: {} });
    expect(missingAnon.status).toBe(404);
    expect(missingAnon.data.status).toBe("error");
  });
});
