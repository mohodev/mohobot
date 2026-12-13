// Classification of a user-entered plugin install source, mirroring the
// backend contract in src/admin/v1/domains/plugins.ts:
//   - GitHub shorthand `owner/repo`, a github.com repo page (optionally
//     /tree/<ref>), or git@github.com:owner/repo
//       -> POST /api/v1/plugins/install/github { repository, ref? }
//   - An https URL whose path ends in .zip
//       -> POST /api/v1/plugins/install/url { url }
//   - Any other https repository URL
//       -> POST /api/v1/plugins/install/git { repository }
//     (controlled shallow clone; installed disabled by default)
// Everything else is rejected here with a reason instead of being sent to
// an endpoint that would refuse it (http, ssh/scp locators, credentials).

const GITHUB_SHORTHAND_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
const GITHUB_SSH_RE =
  /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/i;

const isDotSegment = (value) => value === "." || value === "..";

export function classifyPluginInstallSource(raw) {
  const value = String(raw || "").trim();
  if (!value) {
    return { kind: null, error: "empty", payload: null };
  }

  const ssh = GITHUB_SSH_RE.exec(value);
  if (ssh) {
    const [, owner, repo] = ssh;
    if (isDotSegment(owner) || isDotSegment(repo)) {
      return { kind: null, error: "unsupported", payload: null };
    }
    return {
      kind: "github",
      error: "",
      payload: { repository: `${owner}/${repo}` },
    };
  }

  const shorthand = GITHUB_SHORTHAND_RE.exec(value);
  if (shorthand && !value.includes("://")) {
    const [, owner, repo] = shorthand;
    if (isDotSegment(owner) || isDotSegment(repo)) {
      return { kind: null, error: "unsupported", payload: null };
    }
    return {
      kind: "github",
      error: "",
      payload: { repository: `${owner}/${repo.replace(/\.git$/i, "")}` },
    };
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return { kind: null, error: "unsupported", payload: null };
  }

  if (url.protocol === "http:") {
    return { kind: null, error: "https-required", payload: null };
  }
  if (url.protocol !== "https:" || !url.hostname) {
    return { kind: null, error: "unsupported", payload: null };
  }
  if (url.username || url.password) {
    return { kind: null, error: "credentials", payload: null };
  }

  const host = url.hostname.toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);

  if (host === "github.com" || host === "www.github.com") {
    if (parts.length < 2) {
      return { kind: null, error: "unsupported", payload: null };
    }
    const [owner, rawRepo] = parts;
    const repo = rawRepo.replace(/\.git$/i, "");
    if (isDotSegment(owner) || isDotSegment(repo)) {
      return { kind: null, error: "unsupported", payload: null };
    }
    if (parts.length === 2) {
      return {
        kind: "github",
        error: "",
        payload: { repository: `${owner}/${repo}` },
      };
    }
    if (parts[2] === "tree" && parts.length > 3) {
      const ref = parts.slice(3).join("/");
      return {
        kind: "github",
        error: "",
        payload: { repository: `${owner}/${repo}`, ref },
      };
    }
    // Other github.com paths (releases, blob, ...) are not installable
    // locators; a direct .zip asset URL is handled below only when it is
    // not a repo page, so fall through for .zip paths.
    if (!url.pathname.toLowerCase().endsWith(".zip")) {
      return { kind: null, error: "unsupported", payload: null };
    }
  }

  if (url.pathname.toLowerCase().endsWith(".zip")) {
    return { kind: "url", error: "", payload: { url: value } };
  }

  if (parts.length < 1) {
    return { kind: null, error: "unsupported", payload: null };
  }
  return { kind: "git", error: "", payload: { repository: value } };
}

// POST /api/v1/plugins/validate/repo accepts the same locators as the
// zip-based install routes (url / repository+ref). Git-clone sources have
// no validate endpoint, so they return null and install directly.
export function buildPluginValidatePayload(raw) {
  const classified = classifyPluginInstallSource(raw);
  if (classified.kind === "github" || classified.kind === "url") {
    return { ...classified.payload };
  }
  return null;
}

// GET /api/v1/plugins/market returns the real (currently empty) catalogue
// as `data: []` plus an explanatory envelope message. Normalise both the
// array form and object forms so the UI can show the backend's own reason
// for an empty market instead of inventing one.
export function parsePluginMarketResponse(envelope) {
  const body = envelope && typeof envelope === "object" ? envelope : {};
  const data = body.data;
  let items = [];
  if (Array.isArray(data)) {
    items = data;
  } else if (data && typeof data === "object") {
    for (const key of ["plugins", "items", "list", "results"]) {
      if (Array.isArray(data[key])) {
        items = data[key];
        break;
      }
    }
  }
  return {
    items: items.filter((item) => item && typeof item === "object"),
    message: typeof body.message === "string" ? body.message.trim() : "",
  };
}
