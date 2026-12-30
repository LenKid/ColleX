// HTTP/HTTPS proxy support for Node-side outbound requests (GraphQL, discovery
// HTML/JS bundles, user info, OG metadata, images and videos).
//
// Chromium's login window follows the OS proxy automatically, but Node's `https`
// module does not — so without this, login works behind a proxy while sync fails.
//
// Supported environment variables (read dynamically so runtime/test changes apply):
//   COLLEX_PROXY                        — explicit override for all target protocols
//   HTTPS_PROXY / https_proxy           — proxy for https:// targets
//   HTTP_PROXY / http_proxy             — proxy for http:// targets (also fallback for https)
//   ALL_PROXY / all_proxy               — fallback proxy for any target protocol
//   NO_PROXY / no_proxy                 — comma/space-separated bypass list
//                                         ("*", "x.com", ".twimg.com", "host:8080", "[::1]")
//
// Proxy URLs may be `http://user:pass@host:port`, `https://host:port`, or bare
// `host:port` (assumed `http://`). HTTP CONNECT tunneling is used, so an HTTP proxy
// URL in HTTPS_PROXY is the normal, expected configuration for https targets.

const net = require("net");
const { HttpsProxyAgent } = require("https-proxy-agent");

const PROXY_ENV_KEYS = [
  "COLLEX_PROXY",
  "HTTPS_PROXY", "https_proxy",
  "HTTP_PROXY", "http_proxy",
  "ALL_PROXY", "all_proxy",
];

const agentCache = new Map();
const warnedProxies = new Set();

function normalizeProxyUrl(raw) {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = `http://${value}`;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    if (!warnedProxies.has(`scheme:${parsed.protocol}`)) {
      warnedProxies.add(`scheme:${parsed.protocol}`);
      console.warn(`[proxy] Unsupported proxy protocol ${parsed.protocol} (use http:// or https:// URLs); ignoring.`);
    }
    return null;
  }

  if (!parsed.hostname) return null;
  return parsed.toString();
}

function parseNoProxyRules(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  const rules = [];
  for (const part of raw.split(/[,\s]+/)) {
    let entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") {
      rules.push({ all: true });
      continue;
    }
    entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/.*$/, "");

    let host = entry;
    let port = null;

    if (entry.startsWith("[")) {
      const close = entry.indexOf("]");
      if (close === -1) continue;
      host = entry.slice(1, close);
      const rest = entry.slice(close + 1);
      const portMatch = rest.match(/^:(\d+)$/);
      if (portMatch) port = portMatch[1];
    } else {
      const m = entry.match(/^([^:]+):(\d+)$/);
      if (m) {
        host = m[1];
        port = m[2];
      }
    }

    host = host.replace(/^\*\./, ".").replace(/\.+$/, "");
    const leadingDot = host.startsWith(".");
    host = host.replace(/^\.+/, "");
    if (!host) continue;
    const isIpV4 = /^\d+\.\d+\.\d+\.\d+$/.test(host);
    rules.push({ host, port, allowSubdomains: !isIpV4 && (leadingDot || !host.includes(":")) });
  }
  return rules;
}

function isBypassedByNoProxy(targetUrl, rawNoProxy) {
  const rules = parseNoProxyRules(rawNoProxy);
  if (!rules.length) return false;

  let target;
  try {
    target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return false;
  }

  const protocol = target.protocol.toLowerCase();
  const host = target.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  const port = target.port || (protocol === "https:" ? "443" : "80");

  for (const rule of rules) {
    if (rule.all) return true;
    if (rule.port && rule.port !== port) continue;
    if (host === rule.host) return true;
    if (rule.allowSubdomains && host.endsWith(`.${rule.host}`)) return true;
  }
  return false;
}

function resolveProxyUrl(url, env = process.env) {
  let target;
  try {
    target = url instanceof URL ? url : new URL(String(url));
  } catch {
    return null;
  }
  const protocol = target.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:") return null;

  const pick = (...names) => {
    for (const name of names) {
      const val = env[name];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
    return "";
  };

  const noProxyRaw = (typeof env.NO_PROXY === "string" && env.NO_PROXY.trim())
    ? env.NO_PROXY
    : (env.no_proxy || "");
  if (isBypassedByNoProxy(target, noProxyRaw)) return null;

  let candidate = pick("COLLEX_PROXY");
  if (!candidate) {
    if (protocol === "https:") {
      candidate = pick("HTTPS_PROXY", "https_proxy") || pick("ALL_PROXY", "all_proxy") || pick("HTTP_PROXY", "http_proxy");
    } else {
      candidate = pick("HTTP_PROXY", "http_proxy") || pick("ALL_PROXY", "all_proxy");
    }
  }

  const normalized = normalizeProxyUrl(candidate);
  if (candidate && !normalized && !warnedProxies.has(candidate)) {
    warnedProxies.add(candidate);
    console.warn(`[proxy] Invalid proxy URL "${candidate}" — ignoring.`);
  }
  return normalized;
}

function getProxyAgent(url, env = process.env) {
  const proxyUrl = resolveProxyUrl(url, env);
  if (!proxyUrl) return undefined;

  let agent = agentCache.get(proxyUrl);
  if (!agent) {
    agent = new HttpsProxyAgent(proxyUrl);
    agentCache.set(proxyUrl, agent);
  }
  return agent;
}

// Non-mutating helper: returns a fresh options object with `agent` attached
// only when a proxy applies to this URL. Never sets `agent: null` (which would
// disable keep-alive pooling differently from default globalAgent).
function withProxyOptions(url, options = {}) {
  const agent = getProxyAgent(url);
  return agent ? { ...options, agent } : { ...options };
}

function _clearProxyCacheForTests() {
  for (const agent of agentCache.values()) {
    try { agent.destroy(); } catch {}
  }
  agentCache.clear();
}

function isLoopbackProxy(proxyUrl) {
  try {
    const host = new URL(proxyUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host) || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

function canConnectToProxy(proxyUrl, timeoutMs) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(proxyUrl); } catch { return resolve(true); }
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
    const socket = net.connect({ host, port, timeout: timeoutMs });
    let settled = false;
    const done = (reachable) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reachable);
    };
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

// Chromium's login window follows the OS proxy (direct on Windows when WinINET
// has no proxy), while Node reads proxy env vars. A stale local proxy (e.g. Clash
// was closed) therefore makes every Node request fail with ECONNREFUSED even
// though direct works. At startup, drop only loopback proxy env entries whose
// port is not listening, with a clear warning; remote proxies are never bypassed.
async function disableUnreachableLoopbackProxy(env = process.env, timeoutMs = 600) {
  const proxyUrl = resolveProxyUrl("https://x.com/i/api/graphql/", env);
  if (!proxyUrl || !isLoopbackProxy(proxyUrl)) return false;
  if (await canConnectToProxy(proxyUrl, timeoutMs)) return false;

  let changed = false;
  for (const key of PROXY_ENV_KEYS) {
    if (normalizeProxyUrl(env[key]) === proxyUrl) {
      delete env[key];
      changed = true;
    }
  }
  if (changed) {
    _clearProxyCacheForTests();
    console.warn(
      `[proxy] Configured local proxy ${proxyUrl} is not listening; ignoring it ` +
      `and connecting directly (same as Chromium/OS). Start your proxy or unset ` +
      `HTTPS_PROXY/ALL_PROXY before launching ColleX.`
    );
  }
  return changed;
}

module.exports = {
  resolveProxyUrl,
  getProxyAgent,
  withProxyOptions,
  disableUnreachableLoopbackProxy,
  _clearProxyCacheForTests,
};
