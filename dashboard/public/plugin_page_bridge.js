/*
 * moa plugin page bridge SDK (guest side, runs inside the plugin iframe).
 *
 * Protocol (postMessage):
 *   guest -> host  { channel, session?, kind: "ready" }
 *   guest -> host  { channel, session?, kind: "resize", height }
 *   guest -> host  { channel, session?, kind: "request", requestId, action, ... }
 *   host  -> guest { channel, session?, kind: "context", context }
 *   host  -> guest { channel, session?, kind: "response", requestId, ok, data|error, snapshot? }
 *   host  -> guest { channel, kind: "sse_message"|"sse_state", subscriptionId, ... }
 *
 * Compatibility names are an author-facing contract and are kept:
 * channel "astrbot-plugin-page", globals window.AstrBotPluginView /
 * window.AstrBotPluginPage, CSS variables --astrbot-color-*. moa aliases
 * are provided alongside (dual compat): channel "moa-plugin-page",
 * window.MoaPluginView / window.MoaPluginPage, --moa-color-*.
 * The guest sends on the legacy channel (so older hosts keep working)
 * and listens on both; the host mirrors replies on both channels and
 * this SDK dedupes them.
 *
 * `session` is a per-card nonce the host includes in chat-view messages;
 * the guest adopts it from the first context message and echoes it back.
 * Plugin pages have no session.
 *
 * Capability split, by what the host put in the context:
 *   - context.view present (chat message / workbench snapshot views):
 *     view.action() + view.subscribe() only.
 *   - no context.view (plugin pages, resident launcher views):
 *     apiGet/apiPost/subscribeSSE/upload/download; launcher views also
 *     get chat.fill()/chat.send() for the active chat session.
 */
(function () {
  "use strict";
  if (window.AstrBotPluginView) {
    window.MoaPluginView = window.MoaPluginView || window.AstrBotPluginView;
    window.MoaPluginPage = window.MoaPluginPage || window.AstrBotPluginView;
    window.AstrBotPluginPage = window.AstrBotPluginPage || window.AstrBotPluginView;
    return;
  }

  var SEND_CHANNEL = "astrbot-plugin-page";
  var LISTEN_CHANNELS = ["astrbot-plugin-page", "moa-plugin-page"];
  var VAR_PREFIXES = ["--astrbot-color-", "--moa-color-"];
  var context = null;
  var hostOrigin = null;
  var session = null;
  var pending = new Map();
  var contextListeners = new Set();
  var viewListeners = new Set();
  var sseHandlers = new Map();
  var actionInFlight = false;
  var lastHeight = null;
  var observerStarted = false;
  var tokenNames = [];
  var counter = 0;
  var lastContextSignature = "";
  var lastSseSignature = "";
  var lastSseAt = 0;
  var resolveReady;
  var readyPromise = new Promise(function (resolve) {
    resolveReady = resolve;
  });

  function clone(value) {
    if (value === null || value === undefined) return value;
    if (typeof structuredClone === "function") return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
  }

  function uid() {
    var cryptoObj = typeof crypto !== "undefined" ? crypto : window.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
      return cryptoObj.randomUUID();
    }
    counter += 1;
    return "req-" + Date.now().toString(36) + "-" + counter;
  }

  function post(message) {
    var payload = { channel: SEND_CHANNEL };
    if (session) payload.session = session;
    Object.assign(payload, message);
    window.parent.postMessage(payload, "*");
  }

  function bridgeError(error, fallback) {
    if (typeof error === "string" && error) return new Error(error);
    if (error && typeof error === "object") {
      var err = new Error(error.message || fallback);
      if (error.code) err.code = error.code;
      return err;
    }
    return new Error(fallback);
  }

  function unsupported(capability) {
    var err = new Error(capability + " is unavailable in this plugin view.");
    err.code = "UNSUPPORTED_CAPABILITY";
    return err;
  }

  function kebab(name) {
    return name.replace(/[A-Z]/g, function (ch) {
      return "-" + ch.toLowerCase();
    });
  }

  function applyTheme() {
    var root = document.documentElement;
    if (!root) return;
    var dark = !!(context && context.isDark);
    if (typeof root.setAttribute === "function") {
      root.setAttribute("data-theme", dark ? "dark" : "light");
      root.setAttribute("data-moa-theme", dark ? "dark" : "light");
    }
    var style = root.style;
    if (!style || typeof style.setProperty !== "function") return;
    style.setProperty("color-scheme", dark ? "dark" : "light");
    var colors = context && context.themeColors;
    if (!colors || typeof colors !== "object") return;
    var tokens = {
      primary: colors.primary || (dark ? "#90caf9" : "#1867c0"),
      text: colors.primaryText || colors.text || (dark ? "#e8eaed" : "#212121"),
    };
    Object.keys(colors).forEach(function (key) {
      if (key === "primary" || key === "primaryText" || key === "text") return;
      if (colors[key] === null || colors[key] === undefined) return;
      tokens[kebab(key)] = colors[key];
    });
    tokenNames.forEach(function (name) {
      if (!(name in tokens) && typeof style.removeProperty === "function") {
        VAR_PREFIXES.forEach(function (prefix) {
          style.removeProperty(prefix + name);
        });
      }
    });
    tokenNames = Object.keys(tokens);
    tokenNames.forEach(function (name) {
      VAR_PREFIXES.forEach(function (prefix) {
        style.setProperty(prefix + name, String(tokens[name]));
      });
    });
  }

  function notify(listeners, value) {
    listeners.forEach(function (listener) {
      try {
        listener(clone(value));
      } catch (err) {
        /* A broken plugin listener must not break the bridge. */
      }
    });
  }

  function applyView(view) {
    if (!view || typeof view !== "object" || !context) return false;
    var current = context.view;
    if (
      current &&
      typeof view.revision === "number" &&
      typeof current.revision === "number" &&
      view.revision <= current.revision
    ) {
      return false;
    }
    context.view = clone(view);
    notify(viewListeners, context.view);
    return true;
  }

  function setContext(partial) {
    if (!partial || typeof partial !== "object") return;
    // The host mirrors context on both channels; drop exact duplicates.
    var signature = "";
    try {
      signature = JSON.stringify(partial);
    } catch (err) {
      signature = "";
    }
    if (signature && signature === lastContextSignature && context) return;
    lastContextSignature = signature;
    var rest = clone(partial);
    var view = rest.view;
    delete rest.view;
    var first = !context;
    context = Object.assign({}, context || {}, rest);
    if (view) applyView(view);
    applyTheme();
    notify(contextListeners, context);
    if (first) resolveReady(clone(context));
    startObserver();
    reportHeight();
  }

  function request(action, payload) {
    var requestId = uid();
    return new Promise(function (resolve, reject) {
      pending.set(requestId, { resolve: resolve, reject: reject });
      post(
        Object.assign(
          { kind: "request", requestId: requestId, action: action },
          payload || {},
        ),
      );
    });
  }

  function onMessage(event) {
    if (!event || event.source !== window.parent) return;
    var data = event.data;
    if (!data || LISTEN_CHANNELS.indexOf(data.channel) === -1) return;
    if (hostOrigin !== null && event.origin !== hostOrigin) return;
    if (session !== null && data.session !== session) return;

    if (data.kind === "context") {
      if (hostOrigin === null) hostOrigin = event.origin;
      if (session === null && data.session) session = data.session;
      setContext(data.context);
      return;
    }
    if (data.kind === "response") {
      var entry = pending.get(data.requestId);
      if (!entry) return;
      pending.delete(data.requestId);
      if (data.snapshot) applyView(data.snapshot);
      if (data.ok) entry.resolve(data.data);
      else entry.reject(bridgeError(data.error, "Plugin bridge request failed."));
      return;
    }
    if (data.kind === "sse_message") {
      // Drop the mirrored copy (same event on the other channel).
      var signature =
        data.subscriptionId + "|" + (data.eventType || "") + "|" +
        (data.lastEventId || "") + "|" + data.data;
      var now = Date.now();
      if (signature === lastSseSignature && now - lastSseAt < 100) return;
      lastSseSignature = signature;
      lastSseAt = now;
      var handler = sseHandlers.get(data.subscriptionId);
      if (handler && typeof handler.onMessage === "function") {
        var parsed;
        try {
          parsed = JSON.parse(data.data);
        } catch (err) {
          parsed = undefined;
        }
        try {
          handler.onMessage({
            subscriptionId: data.subscriptionId,
            data: data.data,
            parsed: parsed,
            eventType: data.eventType || "message",
            lastEventId: data.lastEventId || "",
          });
        } catch (err) {
          /* Plugin handler errors stay in the plugin. */
        }
      }
      return;
    }
    if (data.kind === "sse_state") {
      var stateSignature = "state|" + data.subscriptionId + "|" + data.state;
      var stateNow = Date.now();
      if (stateSignature === lastSseSignature && stateNow - lastSseAt < 100) return;
      lastSseSignature = stateSignature;
      lastSseAt = stateNow;
      var stateHandler = sseHandlers.get(data.subscriptionId);
      if (stateHandler && typeof stateHandler.onState === "function") {
        try {
          stateHandler.onState({
            subscriptionId: data.subscriptionId,
            state: data.state,
          });
        } catch (err) {
          /* Plugin handler errors stay in the plugin. */
        }
      }
    }
  }

  function reportHeight() {
    if (!context || !context.view) return;
    var body = document.body;
    if (!body || typeof body.getBoundingClientRect !== "function") return;
    var height = body.getBoundingClientRect().height;
    if (typeof window.getComputedStyle === "function") {
      var computed = window.getComputedStyle(body);
      if (computed) {
        height +=
          (parseFloat(computed.marginTop) || 0) +
          (parseFloat(computed.marginBottom) || 0);
      }
    }
    height = Math.ceil(height);
    if (!Number.isFinite(height) || height <= 0 || height === lastHeight) return;
    lastHeight = height;
    post({ kind: "resize", height: height });
  }

  function startObserver() {
    if (observerStarted) return;
    var body = document.body;
    if (!body) {
      if (typeof document.addEventListener === "function") {
        document.addEventListener("DOMContentLoaded", startObserver, {
          once: true,
        });
      }
      return;
    }
    observerStarted = true;
    if (typeof window.ResizeObserver === "function") {
      new window.ResizeObserver(function () {
        reportHeight();
      }).observe(body);
    }
    reportHeight();
  }

  function ready() {
    if (context) return Promise.resolve(clone(context));
    return readyPromise.then(function () {
      return clone(context);
    });
  }

  function pluginApi(capability, send) {
    if (!context) {
      return ready().then(function () {
        return pluginApi(capability, send);
      });
    }
    if (context.view) return Promise.reject(unsupported(capability));
    return send();
  }

  function upload(endpoint, file, fileName) {
    return pluginApi("Plugin file upload", function () {
      return Promise.resolve(file.arrayBuffer()).then(function (buffer) {
        return request("files:upload", {
          endpoint: endpoint,
          fileBuffer: buffer,
          fileName: fileName || file.name || "upload.bin",
          fileType: file.type || "application/octet-stream",
          fileLastModified: file.lastModified || Date.now(),
        });
      });
    });
  }

  function subscribeSSE(endpoint, options) {
    var opts = options || {};
    return pluginApi("Plugin SSE access", function () {
      var subscriptionId = uid();
      sseHandlers.set(subscriptionId, opts);
      return request("sse:subscribe", {
        endpoint: endpoint,
        params: opts.params || {},
        subscriptionId: subscriptionId,
      }).then(
        function () {
          return subscriptionId;
        },
        function (err) {
          sseHandlers.delete(subscriptionId);
          throw err;
        },
      );
    });
  }

  function unsubscribeSSE(subscriptionId) {
    sseHandlers.delete(subscriptionId);
    return pluginApi("Plugin SSE access", function () {
      return request("sse:unsubscribe", { subscriptionId: subscriptionId });
    });
  }

  var bridge = {
    ready: ready,
    getContext: function () {
      return context ? clone(context) : null;
    },
    onContext: function (listener) {
      contextListeners.add(listener);
      if (context) {
        try {
          listener(clone(context));
        } catch (err) {
          /* See notify(). */
        }
      }
      return function () {
        contextListeners.delete(listener);
      };
    },
    __setInitialContext: function (initial) {
      if (initial) setContext(initial);
    },
    apiGet: function (endpoint, params) {
      return pluginApi("Plugin API access", function () {
        return request("api:get", { endpoint: endpoint, params: params || {} });
      });
    },
    apiPost: function (endpoint, body) {
      return pluginApi("Plugin API access", function () {
        return request("api:post", { endpoint: endpoint, body: body || {} });
      });
    },
    uploadFile: function (endpoint, file) {
      return upload(endpoint, file, file && file.name);
    },
    // Alias with the minimal-SDK signature: upload(endpoint, file, fileName).
    upload: upload,
    downloadFile: function (endpoint, params, filename) {
      return pluginApi("Plugin file download", function () {
        return request("files:download", {
          endpoint: endpoint,
          params: params || {},
          filename: filename,
        });
      });
    },
    // Alias with the minimal-SDK signature: download(endpoint, filename, params).
    download: function (endpoint, filename, params) {
      return pluginApi("Plugin file download", function () {
        return request("files:download", {
          endpoint: endpoint,
          params: params || {},
          filename: filename,
        });
      });
    },
    subscribeSSE: subscribeSSE,
    unsubscribeSSE: unsubscribeSSE,
    // Alias with the minimal-SDK signature:
    // subscribeSse(endpoint, params, handler) -> { subscriptionId, unsubscribe }.
    subscribeSse: function (endpoint, params, handler) {
      return subscribeSSE(endpoint, {
        params: params || {},
        onMessage: handler,
        onState: handler,
      }).then(function (subscriptionId) {
        return {
          subscriptionId: subscriptionId,
          unsubscribe: function () {
            return unsubscribeSSE(subscriptionId);
          },
        };
      });
    },
    view: {
      subscribe: function (listener) {
        viewListeners.add(listener);
        if (context && context.view) {
          try {
            listener(clone(context.view));
          } catch (err) {
            /* See notify(). */
          }
        }
        return function () {
          viewListeners.delete(listener);
        };
      },
      action: function (name, data) {
        return ready().then(function () {
          if (!context.view) throw unsupported("View actions");
          if (actionInFlight) {
            var err = new Error("A view action is already in progress.");
            err.code = "ACTION_IN_PROGRESS";
            throw err;
          }
          actionInFlight = true;
          return request("view:action", {
            input: {
              action_id: name,
              interaction_id: uid(),
              expected_revision: context.view.revision,
              data: data === undefined ? {} : data,
            },
          }).then(
            function (result) {
              actionInFlight = false;
              return result === undefined ? clone(context.view) : result;
            },
            function (err) {
              actionInFlight = false;
              throw err;
            },
          );
        });
      },
    },
    chat: {
      fill: function (text) {
        return chatControl("chat:fill", text);
      },
      send: function (text) {
        return chatControl("chat:send", text);
      },
    },
  };

  function chatControl(action, text) {
    return ready().then(function () {
      if (context.target !== "chat_workbench_with_launcher" || context.view) {
        throw unsupported("Chat control");
      }
      return request(action, {
        text: text,
        sessionId: context.sessionId === undefined ? null : context.sessionId,
      });
    });
  }

  window.AstrBotPluginView = bridge;
  window.AstrBotPluginPage = bridge;
  window.MoaPluginView = bridge;
  window.MoaPluginPage = bridge;
  window.addEventListener("message", onMessage);
  startObserver();
  post({ kind: "ready" });
})();
