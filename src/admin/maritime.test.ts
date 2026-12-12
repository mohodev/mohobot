import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNullLogger } from "../core/logger.js";
import { TaskManager } from "../core/task-manager.js";
import { MemoryStorage } from "../storage/memory.js";
import { FutureTaskStore } from "../tasks/future-task.js";
import { FutureTaskRunner } from "../tasks/future-task-runner.js";
import { AdminServer } from "./server.js";
import { TaskControlFacade } from "./task-control.js";
import {
  MARITIME_ACK, MARITIME_FAILURE, MaritimeChatService, MaritimeError,
  authorizeMaritime, parseMaritimeChatBody, projectSchedules,
  type MaritimeChatInput, type MaritimeOptions,
} from "./maritime.js";

describe("maritime contract units", () => {
  it("drops context and validates the chat body", () => {
    const input = parseMaritimeChatBody({
      message: " hi ", source: "app", conversation_id: "c1",
      context: { secret: "must-not-cross" },
    });
    expect(input).toEqual({ message: "hi", source: "app", conversationId: "c1" });
    expect(JSON.stringify(input)).not.toContain("must-not-cross");
    expect(parseMaritimeChatBody({ message: "x" })).toEqual({
      message: "x", source: "maritime", conversationId: "default",
    });
    expect(() => parseMaritimeChatBody({})).toThrowError(MaritimeError);
    expect(() => parseMaritimeChatBody({ message: "x".repeat(4001) })).toThrowError(/too long/);
    expect(() => parseMaritimeChatBody({ message: "x", conversation_id: "../evil" })).toThrowError(/conversation_id/);
    expect(() => parseMaritimeChatBody({ message: "x", source: "a b" })).toThrowError(/source/);
  });

  it("authorizes by token, loopback only when unconfigured", () => {
    expect(authorizeMaritime({ configuredToken: "s3cret", providedToken: "s3cret", remoteAddress: "203.0.113.9" })).toEqual({ ok: true });
    expect(authorizeMaritime({ configuredToken: "s3cret", providedToken: "wrong", remoteAddress: "127.0.0.1" }).ok).toBe(false);
    expect(authorizeMaritime({ configuredToken: "", providedToken: "", remoteAddress: "::ffff:127.0.0.1" })).toEqual({ ok: true });
    const refused = authorizeMaritime({ configuredToken: "", providedToken: "", remoteAddress: "203.0.113.9" });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.status).toBe(503);
      expect(refused.error).toContain("MOHO_MARITIME_CHAT_TOKEN");
    }
  });

  it("projects schedules without payloads", () => {
    const at = Date.parse("2027-01-01T00:00:00.000Z");
    const rows = projectSchedules(
      [{
        kind: "future-task", recordVersion: 1, id: "t1", type: "discord.deliver",
        payload: { content: "private" }, scheduledAt: at, createdAt: at - 1000,
        status: "pending", retryCount: 0, maxRetries: 0, timeoutMs: 1000, owner: "op",
      }],
      [{ id: "i1", name: "world-tick", paused: false, state: "pending" }],
    );
    expect(rows[0]).toMatchObject({ id: "t1", kind: "future-task", next_run_at: "2027-01-01T00:00:00.000Z" });
    expect(rows[1]).toMatchObject({ id: "i1", kind: "interval", next_run_at: null });
    expect(JSON.stringify(rows)).not.toContain("private");
  });

  it("chat service: unconfigured 503, runner failure degrades, slow turn delivers next POST", async () => {
    await expect(new MaritimeChatService(undefined).submit({ message: "x", source: "s", conversationId: "c" }))
      .rejects.toMatchObject({ status: 503 });
    const failing = new MaritimeChatService(async () => { throw new Error("boom"); });
    expect(await failing.submit({ message: "x", source: "s", conversationId: "c" }))
      .toEqual({ response: MARITIME_FAILURE, pending: false });

    const slow = new MaritimeChatService(
      async (input) => { await new Promise((r) => setTimeout(r, 120)); return `reply:${input.message}`; },
      { timeoutMs: 20 },
    );
    expect(await slow.submit({ message: "first", source: "s", conversationId: "c" }))
      .toEqual({ response: MARITIME_ACK, pending: true });
    await new Promise((r) => setTimeout(r, 200));
    // Next POST delivers the finished first reply; its own reply follows.
    expect(await slow.submit({ message: "second", source: "s", conversationId: "c" }))
      .toEqual({ response: "reply:first", pending: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(await slow.submit({ message: "third", source: "s", conversationId: "c" }))
      .toEqual({ response: "reply:second", pending: false });
  });

  it("pollOnce executes due tasks without timers and never resurrects after stop", async () => {
    const storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    const store = new FutureTaskStore(storage);
    const runner = new FutureTaskRunner({ store, logger: createNullLogger() });
    let runs = 0;
    runner.register("world.tick", async () => { runs += 1; return { ok: true }; });
    await store.schedule({ type: "world.tick", payload: {}, scheduledAt: Date.now() - 1000, owner: "test" });
    await runner.pollOnce();
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(1);
    await runner.stop();
    await store.schedule({ type: "world.tick", payload: {}, scheduledAt: Date.now() - 1000, owner: "test" });
    await runner.pollOnce();
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(1);
    await storage.close();
  });
});

describe("maritime contract HTTP", () => {
  let root = "";
  let storage: MemoryStorage;
  let server: AdminServer | undefined;
  let tasks: TaskManager | undefined;
  let base = "";

  async function start(maritime: MaritimeOptions, snapshots: unknown[] = [], extra: Record<string, unknown> = {}) {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "mohobot-maritime-"));
    await fs.mkdir(path.join(root, "webui"), { recursive: true });
    await fs.writeFile(path.join(root, "webui", "index.html"), "<h1>console</h1>");
    storage = new MemoryStorage({ logger: createNullLogger() });
    await storage.init();
    tasks = new TaskManager({ logger: createNullLogger() });
    tasks.spawn(async () => {}, { name: "world-tick", intervalMs: 60_000 });
    server = new AdminServer({
      rootDir: root, host: "127.0.0.1", port: 0, token: "master", logger: createNullLogger(),
      storage, snapshots: () => snapshots as never,
      taskControl: new TaskControlFacade({ tasks }),
      maritime,
      ...extra,
    });
    await server.start();
    base = `http://127.0.0.1:${server.port}`;
  }

  afterEach(async () => {
    await server?.stop();
    await tasks?.stopAll();
    await storage?.close();
    if (root) await fs.rm(root, { recursive: true, force: true });
    server = undefined; tasks = undefined; root = "";
  });

  it("GET /health is public, minimal and method-checked", async () => {
    await start({ token: "tok", chat: async () => "hi" });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect((await fetch(`${base}/health`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/chat`)).status).toBe(405);
  });

  it("POST /chat requires the configured token and returns {response}", async () => {
    const seen: MaritimeChatInput[] = [];
    await start({
      token: "tok",
      chat: async (input) => { seen.push(input); return `echo:${input.message}`; },
    });
    const post = (headers: Record<string, string>) => fetch(`${base}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ message: "hello", source: "app", conversation_id: "c9", context: { x: "drop-me" } }),
    });
    expect((await post({})).status).toBe(401);
    expect((await post({ "x-maritime-token": "wrong" })).status).toBe(401);
    const ok = await post({ "x-maritime-token": "tok" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ response: "echo:hello", conversation_id: "c9", pending: false });
    expect(seen).toEqual([{ message: "hello", source: "app", conversationId: "c9" }]);
    const bearer = await post({ authorization: "Bearer tok" });
    expect(bearer.status).toBe(200);
    const bad = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-maritime-token": "tok" },
      body: JSON.stringify({ message: "" }),
    });
    expect(bad.status).toBe(400);
  });

  it("POST /chat without a token allows loopback peers", async () => {
    await start({ token: "", chat: async () => "local" });
    const res = await fetch(`${base}/chat`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { response?: unknown }).response).toBe("local");
  });

  it("POST /chat rate limits per peer with retry-after", async () => {
    await start({ token: "tok", rateLimitPerMinute: 2, chat: async () => "hi" });
    const post = () => fetch(`${base}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-maritime-token": "tok" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    const limited = await post();
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("GET /schedules lists future + interval wake entries, gated, payload-free", async () => {
    let wakes = 0;
    await start({ token: "tok", schedulerMode: "maritime", onWake: () => { wakes += 1; }, chat: async () => "hi" });
    const store = new FutureTaskStore(storage);
    const at = Date.now() + 3_600_000;
    await store.schedule({
      type: "discord.deliver", payload: { content: "private-body" }, scheduledAt: at, owner: "test",
    });
    expect((await fetch(`${base}/schedules`)).status).toBe(401);
    const res = await fetch(`${base}/schedules`, { headers: { "x-maritime-token": "tok" } });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.mode).toBe("maritime");
    expect(body.schedules).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "future-task", type: "discord.deliver", next_run_at: new Date(at).toISOString() }),
      expect.objectContaining({ kind: "interval", name: "world-tick", next_run_at: null }),
    ]));
    expect(JSON.stringify(body)).not.toContain("private-body");
    expect(wakes).toBe(1);
  });

  it("wake path runs files cleanupIfDue alongside onWake; cleanup failure blocks neither", async () => {
    let wakes = 0;
    const cleanupIfDue = vi.fn(() => { throw new Error("cleanup boom"); });
    await start(
      { token: "tok", schedulerMode: "maritime", onWake: () => { wakes += 1; }, chat: async () => "hi" },
      [],
      { v1FilesStore: { cleanupIfDue } },
    );
    const schedules = await fetch(`${base}/schedules`, { headers: { "x-maritime-token": "tok" } });
    expect(schedules.status).toBe(200);
    expect(wakes).toBe(1);
    expect(cleanupIfDue).toHaveBeenCalledTimes(1);

    const chat = await fetch(`${base}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-maritime-token": "tok" },
      body: JSON.stringify({ message: "hi" }),
    });
    expect(chat.status).toBe(200);
    expect(wakes).toBe(2);
    expect(cleanupIfDue).toHaveBeenCalledTimes(2);

    // /health and /readyz are not wake paths: no poll, no cleanup.
    expect((await fetch(`${base}/health`)).status).toBe(200);
    // 503 = no bot running in this fixture; still not a wake path.
    expect((await fetch(`${base}/readyz`, { headers: { "x-maritime-token": "tok" } })).status).toBe(503);
    expect(wakes).toBe(2);
    expect(cleanupIfDue).toHaveBeenCalledTimes(2);
  });

  it("wake without a files store or files dir creates nothing", async () => {
    let wakes = 0;
    await start({ token: "tok", schedulerMode: "maritime", onWake: () => { wakes += 1; }, chat: async () => "hi" });
    const res = await fetch(`${base}/schedules`, { headers: { "x-maritime-token": "tok" } });
    expect(res.status).toBe(200);
    expect(wakes).toBe(1);
    await expect(fs.stat(path.join(root, "data", "files"))).rejects.toThrow();
  });

  it("GET /readyz is gated and reports bot readiness", async () => {
    await start(
      { token: "tok", chat: async () => "hi" },
      [{ id: "main", running: true, provider: "mock", model: "m", gateway: { connected: true } }],
    );
    expect((await fetch(`${base}/readyz`)).status).toBe(401);
    const res = await fetch(`${base}/readyz`, { headers: { "x-maritime-token": "tok" } });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.status).toBe("ready");
    expect(body.bots[0]).toMatchObject({ id: "main", running: true, gateway_connected: true });
    expect(body.maritime).toMatchObject({ chat_configured: true, token_configured: true });
  });
});
