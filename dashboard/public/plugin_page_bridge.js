/*
 * Plugin page bridge SDK (vendored).
 *
 * Injected into plugin view iframes by the dashboard host. Chat views
 * (PluginViewCard) fetch this source from /api/plugin/page/bridge-sdk.js
 * and inline it into the srcdoc document; plugin pages and workbench
 * launcher views (PluginViewFrame) load it as part of the served page.
 * Either way it talks to the host window over postMessage:
 *
 *   guest -> host  { channel, session?, kind: "ready" }
 *   guest -> host  { channel, session?, kind: "resize", height }
 *   guest -> host  { channel, session?, kind: "request", requestId, action, ... }
 *   host  -> guest { channel, session?, kind: "context", context }
 *   host  -> guest { channel, session?, kind: "response", requestId, ok, data|error, snapshot? }
 *   host  -> guest { channel, kind: "sse_message"|"sse_state", subscriptionId, ... }
 *
 * `session` is a per-card nonce the host includes in chat-view messages;
 * the guest adopts it from the first context message and echoes it back so
 * the host can tell its own iframe apart. Plugin pages have no session.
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
  if (window.AstrBotPluginView) return;

  var CHANNEL = "astrbot-plugin-page";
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
    var payload = { channel: CHANNEL };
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
        style.removeProperty("--astrbot-color-" + name);
      }
    });
    tokenNames = Object.keys(tokens);
    tokenNames.forEach(function (name) {
      style.setProperty("--astrbot-color-" + name, String(tokens[name]));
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
      post(Object.assign({ kind: "request", requestId: requestId, action: action }, payload || {}));
    });
  }

  function onMessage(event) {
    if (!event || event.source !== window.parent) return;
    var data = event.data;
    if (!data || data.channel !== CHANNEL) return;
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
        height += (parseFloat(computed.marginTop) || 0) + (parseFloat(computed.marginBottom) || 0);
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
        document.addEventListener("DOMContentLoaded", startObserver, { once: true });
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
      return pluginApi("Plugin file upload", function () {
        return Promise.resolve(file.arrayBuffer()).then(function (buffer) {
          return request("files:upload", {
            endpoint: endpoint,
            fileBuffer: buffer,
            fileName: file.name,
            fileType: file.type,
            fileLastModified: file.lastModified,
          });
        });
      });
    },
    downloadFile: function (endpoint, params, filename) {
      return pluginApi("Plugin file download", function () {
        return request("files:download", {
          endpoint: endpoint,
          params: params || {},
          filename: filename,
        });
      });
    },
    subscribeSSE: function (endpoint, options) {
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
    },
    unsubscribeSSE: function (subscriptionId) {
      sseHandlers.delete(subscriptionId);
      return pluginApi("Plugin SSE access", function () {
        return request("sse:unsubscribe", { subscriptionId: subscriptionId });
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
  window.addEventListener("message", onMessage);
  startObserver();
  post({ kind: "ready" });
})();
