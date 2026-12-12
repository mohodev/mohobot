/**
 * AstrBot chat WebSocket channel (`GET /api/v1/chat/ws` and
 * `GET /api/v1/unified-chat/ws`, registered in chat.ts; this module
 * exports an empty `routes` array like chat-runs.ts so the generated
 * barrel never double-registers the paths).
 *
 * Why real: the dashboard offers a user-selectable websocket transport
 * (ChatSettingsDialog -> transportMode) and useMessages.ts then opens
 * unified-chat/ws and sends `{ct:'chat', t:'send', session_id,
 * message_id, message, flags, locale, selected_provider,
 * selected_model}` frames, expecting the same stream payloads the SSE
 * runs emit (processStreamPayload, `type`/`t === 'end'` finishes a
 * turn). So a send frame here is executed by the exact same
 * {@link sendChatMessage} handler as `POST /api/v1/chat` -- formal
 * pipeline, attachments, persistence and stop semantics are shared,
 * never reimplemented -- and each run event is written back as one
 * text frame `{...event, ct:'chat', t:event.type, message_id,
 * session_id}`.
 *
 * Auth is the framework's: AdminServer authenticates the upgrade from
 * the Authorization header or the `mohobot.bearer.<token>`
 * subprotocol before this handler runs; query-string tokens are
 * refused there and the dashboard no longer sends one. The selected
 * subprotocol is echoed in the 101 response, as browsers require.
 *
 * Frame protocol (client -> server, JSON text frames):
 * - `{ct:'chat', t:'send', session_id, message_id, message, flags?,
 *   locale?, selected_provider?, selected_model?}` starts a run.
 * - `{ct:'chat', t:'stop', session_id, message_id?}` stops the
 *   session's running runs (same handler as the REST stop route) and
 *   answers `{t:'stop_result', data:{stopped, run_ids, session_id}}`;
 *   the run itself still terminates with its normal break/end events.
 * - `{ct:'chat', t:'ping'}` answers `{t:'pong'}` (application level;
 *   protocol ping frames are answered with pong frames too).
 * - Anything else -- `ct:'live'` voice frames, unknown `t`, binary
 *   frames, malformed JSON -- gets an explicit `{t:'error',
 *   data:{code, message}}` frame (plus `end` when a message_id was
 *   supplied, so the frontend turn finishes instead of hanging).
 *   Live voice lives on its own socket (`/api/v1/live-chat/ws`,
 *   chat-live-ws.ts, sharing this module's codec/connection core);
 *   it is never faked over this socket.
 *
 * Disconnect is not cancellation, exactly like SSE: closing the
 * socket unsubscribes its run streams and frees the connection slot;
 * the run keeps going and stays resumable via
 * `GET /api/v1/chat/runs/{run_id}/stream`. Cancellation is the stop
 * frame / REST stop route.
 *
 * The wire codec is a minimal RFC 6455 server implementation (no new
 * dependency: `ws` is only a transitive dep of discord.js and must
 * not be imported undeclared). Client frames must be masked, RSV
 * bits and fragmented control frames are protocol errors, messages
 * are capped at 1 MiB (attachment parts carry ids, not bytes), at
 * most 4 concurrent sends per socket and 64 sockets process-wide.
 * The server pings every 30s and drops sockets that have not ponged
 * for 75s.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import type { V1Context, V1Route } from '../registry.js';
import { sendChatMessage, stopChatSession } from './chat-runs.js';
import { err, rec, str, type Rec, type Result } from './chat-store.js';

/** Empty on purpose; see the module header (chat.ts owns registration). */
export const routes: V1Route[] = [];

export const CHAT_WS_MAX_MESSAGE_BYTES = 1024 * 1024;
export const CHAT_WS_MAX_CONNECTIONS = 64;
export const CHAT_WS_MAX_SENDS_PER_SOCKET = 4;
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 75_000;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;
const KNOWN_OPCODES = new Set([
  OP_CONTINUATION, OP_TEXT, OP_BINARY, OP_CLOSE, OP_PING, OP_PONG,
]);

/** Opcodes sibling ws handlers (chat-live-ws.ts) need. */
export const WS_OP_TEXT = OP_TEXT;
export const WS_OP_BINARY = OP_BINARY;

export class WsProtocolError extends Error {
  readonly closeCode: number;
  constructor(closeCode: number, message: string) {
    super(message);
    this.name = 'WsProtocolError';
    this.closeCode = closeCode;
  }
}

export interface WsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
}

/** Encode one unmasked server frame. */
export function encodeWsFrame(opcode: number, payload: Buffer | string): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  let header: Buffer;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

/**
 * Incremental parser for masked client frames. `push` returns every
 * complete frame in the chunk and throws {@link WsProtocolError} on
 * framing violations; the caller closes with that code.
 */
export class WsFrameParser {
  #buffer: Buffer = Buffer.alloc(0);
  readonly #maxPayload: number;

  constructor(maxPayload = CHAT_WS_MAX_MESSAGE_BYTES) {
    this.#maxPayload = maxPayload;
  }

  push(chunk: Buffer): WsFrame[] {
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;
    const frames: WsFrame[] = [];
    for (;;) {
      const frame = this.#next();
      if (!frame) return frames;
      frames.push(frame);
    }
  }

  #next(): WsFrame | undefined {
    const buf = this.#buffer;
    if (buf.length < 2) return undefined;
    const fin = (buf[0]! & 0x80) !== 0;
    const rsv = buf[0]! & 0x70;
    const opcode = buf[0]! & 0x0f;
    const masked = (buf[1]! & 0x80) !== 0;
    let length = buf[1]! & 0x7f;
    let offset = 2;
    if (rsv !== 0) throw new WsProtocolError(1002, 'RSV bits set without a negotiated extension');
    if (!KNOWN_OPCODES.has(opcode)) throw new WsProtocolError(1002, `unknown opcode ${opcode}`);
    if (!masked) throw new WsProtocolError(1002, 'client frames must be masked');
    if (length === 126) {
      if (buf.length < offset + 2) return undefined;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return undefined;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(this.#maxPayload)) {
        throw new WsProtocolError(1009, 'websocket message too large');
      }
      length = Number(big);
    }
    if (length > this.#maxPayload) {
      throw new WsProtocolError(1009, 'websocket message too large');
    }
    if (opcode >= OP_CLOSE && (!fin || length > 125)) {
      throw new WsProtocolError(1002, 'control frames must be final and <= 125 bytes');
    }
    if (buf.length < offset + 4 + length) return undefined;
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.from(buf.subarray(offset, offset + length));
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = payload[i]! ^ mask[i % 4]!;
    }
    this.#buffer = buf.subarray(offset + length);
    return { fin, opcode, payload };
  }
}

const connections = new Set<object>();

/** Live chat websocket connections (ops/test introspection). */
export function chatWebSocketConnectionCount(): number {
  return connections.size;
}

/** Plain-HTTP hit on a ws route: explicit 426, never a fake stream. */
export async function chatWebSocketHttpHandler(): Promise<Result> {
  return err(
    426,
    'websocket upgrade required; authenticate with an Authorization header or the mohobot.bearer.<token> subprotocol (query-string tokens are not accepted)',
  );
}

function refuseUpgrade(socket: Socket, status: number, message: string): void {
  const body = JSON.stringify({ status: 'error', message, data: {} });
  try {
    socket.write(
      `HTTP/1.1 ${status} Error\r\ncontent-type: application/json; charset=utf-8\r\n`
      + `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    );
  } catch { /* socket already gone */ }
  socket.destroy();
}

const SUBPROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function selectedSubprotocol(req: IncomingMessage): string | undefined {
  const offered = String(req.headers['sec-websocket-protocol'] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => SUBPROTOCOL_TOKEN.test(value));
  // Echo the auth subprotocol when offered (browsers abort the
  // handshake if none of the offered protocols is selected).
  return offered.find((value) => value.startsWith('mohobot.bearer.')) ?? offered[0];
}

/** One accepted websocket connection, as handed to a route handler. */
export interface WsConnection {
  /** Aborted when the socket closes for any reason. */
  signal: AbortSignal;
  readonly closed: boolean;
  sendFrame(opcode: number, payload: Buffer | string): boolean;
  sendJson(value: Rec): boolean;
  closeWith(code: number, reason: string): void;
}

export interface ServeWsOptions {
  /** Per-message cap for the frame parser + fragment reassembly. */
  maxMessageBytes?: number;
  /** Slow-consumer guard: destroy past this many unflushed bytes. */
  maxBufferedBytes?: number;
  onMessage: (opcode: number, payload: Buffer, conn: WsConnection) => void;
  onClose?: () => void;
}

/**
 * Shared RFC 6455 connection core for the chat-domain ws routes
 * (chat/unified-chat here, live-chat in chat-live-ws.ts): handshake
 * (echoing the auth subprotocol), masked-frame parsing, fragment
 * reassembly, ping/pong heartbeat, protocol-error closes and
 * disconnect cleanup. The framework has already authenticated and
 * permission-checked the upgrade before this runs. Returns undefined
 * when the upgrade was refused (bad/missing key or version).
 * `onMessage` may fire synchronously (bytes already in `head`)
 * before this returns, hence the connection is passed to it.
 */
export function serveWsConnection(
  ctx: V1Context,
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  options: ServeWsOptions,
): WsConnection | undefined {
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  if (typeof key !== 'string' || !key.trim()) {
    refuseUpgrade(socket, 400, 'sec-websocket-key header required');
    return undefined;
  }
  if (version !== undefined && String(version).trim() !== '13') {
    refuseUpgrade(socket, 400, 'only websocket version 13 is supported');
    return undefined;
  }
  const accept = createHash('sha1').update(key.trim() + WS_GUID).digest('base64');
  const protocol = selectedSubprotocol(req);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'upgrade: websocket\r\n'
    + 'connection: Upgrade\r\n'
    + `sec-websocket-accept: ${accept}\r\n`
    + (protocol ? `sec-websocket-protocol: ${protocol}\r\n` : '')
    + '\r\n',
  );
  socket.setNoDelay?.(true);

  const maxMessageBytes = options.maxMessageBytes ?? CHAT_WS_MAX_MESSAGE_BYTES;
  const maxBufferedBytes = options.maxBufferedBytes ?? 4 * 1024 * 1024;
  const controller = new AbortController();
  const parser = new WsFrameParser(maxMessageBytes);
  let fragments: { opcode: number; chunks: Buffer[]; size: number } | undefined;
  let lastPongAt = Date.now();
  let closed = false;

  const sendFrame = (opcode: number, payload: Buffer | string): boolean => {
    if (closed || socket.destroyed || !socket.writable) return false;
    // Slow-consumer guard: a socket with MiBs still buffered is not
    // reading and must not pin run/audio output.
    if (socket.writableLength > maxBufferedBytes) {
      socket.destroy();
      return false;
    }
    try {
      socket.write(encodeWsFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  };
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    fragments = undefined;
    options.onClose?.();
    // Unsubscribe this socket's streams; runs themselves keep going
    // and stay resumable (SSE disconnect parity).
    controller.abort();
  };
  const closeWith = (code: number, reason: string): void => {
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2, 'utf8');
    sendFrame(OP_CLOSE, payload.subarray(0, 125));
    cleanup();
    socket.end();
  };
  const conn: WsConnection = {
    signal: controller.signal,
    get closed() { return closed; },
    sendFrame,
    sendJson: (value: Rec) => sendFrame(OP_TEXT, JSON.stringify(value)),
    closeWith,
  };

  const heartbeat = setInterval(() => {
    if (Date.now() - lastPongAt > HEARTBEAT_TIMEOUT_MS) {
      socket.destroy();
      return;
    }
    sendFrame(OP_PING, Buffer.alloc(0));
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  function handleFrame(frame: WsFrame): void {
    if (closed) return;
    switch (frame.opcode) {
      case OP_PING:
        sendFrame(OP_PONG, frame.payload);
        return;
      case OP_PONG:
        lastPongAt = Date.now();
        return;
      case OP_CLOSE: {
        sendFrame(OP_CLOSE, frame.payload.subarray(0, 125));
        cleanup();
        socket.end();
        return;
      }
      case OP_TEXT:
      case OP_BINARY:
        if (fragments) {
          closeWith(1002, 'new data frame before fragmented message finished');
          return;
        }
        if (frame.fin) {
          options.onMessage(frame.opcode, frame.payload, conn);
        } else {
          fragments = { opcode: frame.opcode, chunks: [frame.payload], size: frame.payload.length };
        }
        return;
      case OP_CONTINUATION: {
        if (!fragments) {
          closeWith(1002, 'continuation frame without a fragmented message');
          return;
        }
        fragments.chunks.push(frame.payload);
        fragments.size += frame.payload.length;
        if (fragments.size > maxMessageBytes) {
          closeWith(1009, 'websocket message too large');
          return;
        }
        if (frame.fin) {
          const { opcode, chunks } = fragments;
          fragments = undefined;
          options.onMessage(opcode, Buffer.concat(chunks), conn);
        }
        return;
      }
      default:
        closeWith(1002, `unknown opcode ${frame.opcode}`);
    }
  }

  const onData = (chunk: Buffer): void => {
    let frames: WsFrame[];
    try {
      frames = parser.push(chunk);
    } catch (error) {
      if (error instanceof WsProtocolError) closeWith(error.closeCode, error.message);
      else closeWith(1002, 'websocket protocol error');
      return;
    }
    for (const frame of frames) handleFrame(frame);
  };

  socket.on('data', onData);
  socket.once('close', cleanup);
  socket.once('error', () => {
    cleanup();
    socket.destroy();
  });
  // Upgraded sockets are half-open capable: a client FIN without a
  // close frame must still be answered or the socket (and server
  // shutdown) hangs.
  socket.once('end', () => {
    cleanup();
    socket.end();
  });
  ctx.signal?.addEventListener('abort', () => {
    cleanup();
    socket.destroy();
  }, { once: true });
  if (head && head.length > 0) onData(head);
  return conn;
}

/** Refuse an upgrade before the handshake (shared with live-chat). */
export function refuseWsUpgrade(socket: Socket, status: number, message: string): void {
  refuseUpgrade(socket, status, message);
}

/**
 * Upgrade handler for both chat ws routes. The framework has already
 * authenticated and permission-checked the request; this only speaks
 * RFC 6455 and dispatches chat frames onto the shared run handlers.
 */
export function handleChatWebSocket(
  ctx: V1Context,
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
): void {
  if (connections.size >= CHAT_WS_MAX_CONNECTIONS) {
    refuseUpgrade(socket, 503, 'too many chat websocket connections');
    return;
  }
  const marker = {};
  connections.add(marker);
  const activeSends = new Map<string, string>(); // message_id -> session_id
  let conn: WsConnection | undefined;

  const sendError = (
    code: string,
    message: string,
    ids: { messageId?: string; sessionId?: string } = {},
    end = true,
  ): void => {
    conn?.sendJson({
      ct: 'chat', t: 'error', type: 'error',
      ...(ids.messageId ? { message_id: ids.messageId } : {}),
      ...(ids.sessionId ? { session_id: ids.sessionId } : {}),
      data: { code, message },
    });
    if (end && ids.messageId) {
      conn?.sendJson({
        ct: 'chat', t: 'end', type: 'end',
        message_id: ids.messageId,
        ...(ids.sessionId ? { session_id: ids.sessionId } : {}),
        data: { status: 'failed' },
      });
    }
  };

  async function handleSend(payload: Rec): Promise<void> {
    const sessionId = str(payload.session_id);
    const messageId = str(payload.message_id) || randomUUID();
    if (!sessionId) {
      sendError('session_required', 'session_id is required', { messageId });
      return;
    }
    if (activeSends.has(messageId)) {
      // No end frame: it would finish the original turn in the client.
      sendError('duplicate_message_id', `message_id ${messageId} is already streaming on this socket`,
        { messageId, sessionId }, false);
      return;
    }
    if (activeSends.size >= CHAT_WS_MAX_SENDS_PER_SOCKET) {
      sendError('too_many_concurrent_sends',
        `at most ${CHAT_WS_MAX_SENDS_PER_SOCKET} concurrent sends per socket`,
        { messageId, sessionId });
      return;
    }
    activeSends.set(messageId, sessionId);
    try {
      const result = await sendChatMessage({
        ...ctx,
        body: {
          session_id: sessionId,
          message: payload.message,
          flags: payload.flags,
          locale: payload.locale,
          selected_provider: payload.selected_provider,
          selected_model: payload.selected_model,
          ...(payload._skip_user_history === true ? { _skip_user_history: true } : {}),
          ...(str(payload._turn_id) ? { _turn_id: str(payload._turn_id) } : {}),
        },
        signal: conn?.signal ?? ctx.signal,
      });
      const body = result.body as AsyncIterable<Rec> | undefined;
      if (result.status >= 400 || !body || typeof body[Symbol.asyncIterator] !== 'function') {
        const message = str(rec(result.body).message) || 'chat request failed';
        const code = result.status === 404
          ? 'session_not_found'
          : result.status === 400 ? 'invalid_message' : 'chat_request_failed';
        sendError(code, message, { messageId, sessionId });
        return;
      }
      for await (const event of body) {
        if (conn?.closed) break;
        conn?.sendJson({
          ...event,
          ct: 'chat',
          t: str(event.type) || 'message',
          message_id: messageId,
          session_id: sessionId,
        });
      }
    } catch (error) {
      if (!conn?.closed) {
        sendError('chat_run_failed',
          error instanceof Error ? error.message : 'chat run failed',
          { messageId, sessionId });
      }
    } finally {
      activeSends.delete(messageId);
    }
  }

  async function handlePayload(payload: Rec): Promise<void> {
    const channel = str(payload.ct);
    const kind = str(payload.t) || str(payload.type);
    const messageId = str(payload.message_id) || undefined;
    const sessionId = str(payload.session_id) || undefined;
    if (channel && channel !== 'chat') {
      sendError(
        channel === 'live' ? 'live_not_available' : 'unsupported_channel',
        channel === 'live'
          ? 'live voice frames belong on /api/v1/live-chat/ws, not the chat channel'
          : `unsupported websocket channel: ${channel}`,
        { messageId, sessionId },
      );
      return;
    }
    if (kind === 'ping') {
      conn?.sendJson({ ct: 'chat', t: 'pong', type: 'pong', ...(messageId ? { message_id: messageId } : {}) });
      return;
    }
    if (kind === 'stop') {
      if (!sessionId) {
        sendError('session_required', 'session_id is required to stop a run', { messageId }, false);
        return;
      }
      const result = await stopChatSession({
        ...ctx,
        params: { session_id: sessionId },
        body: {},
        signal: conn?.signal ?? ctx.signal,
      });
      if (result.status >= 400) {
        sendError('session_not_found',
          str(rec(result.body).message) || 'session not found',
          { messageId, sessionId }, false);
        return;
      }
      conn?.sendJson({
        ct: 'chat', t: 'stop_result', type: 'stop_result',
        ...(messageId ? { message_id: messageId } : {}),
        session_id: sessionId,
        data: rec(result.body).data ?? {},
      });
      return;
    }
    if (kind && kind !== 'send') {
      sendError('unsupported_frame', `unsupported chat websocket frame type: ${kind}`,
        { messageId, sessionId });
      return;
    }
    await handleSend(payload);
  }

  function handleMessage(opcode: number, payload: Buffer, connection: WsConnection): void {
    conn = connection;
    if (opcode === OP_BINARY) {
      sendError('binary_not_supported',
        'binary websocket frames are not supported on the chat channel (live audio goes to /api/v1/live-chat/ws)',
        {}, false);
      return;
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
    } catch {
      connection.closeWith(1007, 'text frame is not valid UTF-8');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      sendError('invalid_json', 'websocket frame is not valid JSON', {}, false);
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendError('invalid_frame', 'websocket frame must be a JSON object', {}, false);
      return;
    }
    void handlePayload(parsed as Rec).catch(() => {
      /* handleSend/handlePayload report their own errors as frames */
    });
  }

  conn = serveWsConnection(ctx, req, socket, head, {
    onMessage: handleMessage,
    onClose: () => {
      connections.delete(marker);
      activeSends.clear();
    },
  });
  if (!conn) connections.delete(marker);
}
