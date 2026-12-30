// Offline proxy tests — no internet required.
// Uses: (1) pure env-object resolution tests, (2) mocked https to assert `agent`
// options, (3) real TCP sockets against closed ports and a real local HTTP CONNECT
// proxy server to prove traffic is tunneled (and never silently bypasses proxy).

const assert = require("assert");
const http = require("http");
const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { HttpsProxyAgent } = require("https-proxy-agent");
const proxy = require("../src/proxy");
const tw = require("../src/twitter");
const { createServer } = require("../server");
const { mockHttps } = require("./helpers/http-mock");

const PROXY_ENV_KEYS = [
  "COLLEX_PROXY",
  "HTTP_PROXY", "http_proxy",
  "HTTPS_PROXY", "https_proxy",
  "ALL_PROXY", "all_proxy",
  "NO_PROXY", "no_proxy",
];

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeCreds(extra = {}) {
  return {
    bearerToken: "test-bearer",
    ct0: "test-ct0",
    authToken: "test-auth-" + Math.random().toString(36).slice(2),
    queryId: "qidTest",
    ...extra,
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "collex-proxy-test-"));
}

// Reserve a port and immediately close it so connections to it get ECONNREFUSED.
async function getClosedPort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

function httpGetJson(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(new Error("client timeout")); });
  });
}

// Minimal real HTTP CONNECT proxy for local socket tests.
// `connectUpstream(host, port)` optionally overrides where the tunnel connects.
function startConnectProxy({ connectUpstream, requireAuthHeader } = {}) {
  const connections = [];
  const sockets = new Set();

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      client.removeListener("data", onData);

      const headerText = buf.slice(0, headerEnd).toString("utf8");
      const rest = buf.slice(headerEnd + 4);
      const lines = headerText.split("\r\n");
      const m = lines[0].match(/^CONNECT\s+([^\s]+)\s+HTTP/i);
      const headersLower = {};
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(":");
        if (idx !== -1) headersLower[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }

      if (!m) {
        client.end("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n");
        return;
      }

      const authority = m[1];
      const lastColon = authority.lastIndexOf(":");
      const host = authority.slice(0, lastColon).replace(/^\[|\]$/g, "");
      const port = Number(authority.slice(lastColon + 1));
      connections.push({ authority, host, port, headers: headersLower });

      if (requireAuthHeader && headersLower["proxy-authorization"] !== requireAuthHeader) {
        client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"proxy\"\r\nContent-Length: 0\r\n\r\n");
        return;
      }

      const upstream = connectUpstream
        ? connectUpstream(host, port)
        : net.connect(port, host);

      sockets.add(upstream);
      upstream.on("close", () => sockets.delete(upstream));

      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest.length) upstream.write(rest);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => {
        if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      });
      client.on("close", () => upstream.destroy());
    };

    client.on("data", onData);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        connections,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Pure URL / env resolution (env passed explicitly, no global state)
// ---------------------------------------------------------------------------

test("resolveProxyUrl returns null when no proxy env is set", () => {
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/i/api/graphql/a/B", {}), null);
  assert.strictEqual(proxy.getProxyAgent("https://x.com/", {}), undefined);
});

test("resolveProxyUrl precedence: HTTPS_PROXY > ALL_PROXY > HTTP_PROXY for https; HTTP_PROXY first for http", () => {
  const env = {
    HTTPS_PROXY: "http://https-proxy:8080",
    HTTP_PROXY: "http://http-proxy:8080",
    ALL_PROXY: "http://all-proxy:8080",
  };
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/a", env), "http://https-proxy:8080/");

  const withoutHttps = { HTTP_PROXY: "http://http-proxy:8080", ALL_PROXY: "http://all-proxy:8080" };
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/a", withoutHttps), "http://all-proxy:8080/");
  assert.strictEqual(
    proxy.resolveProxyUrl("https://x.com/a", { HTTP_PROXY: "http://http-proxy:8080" }),
    "http://http-proxy:8080/"
  );

  const onlyAll = { ALL_PROXY: "http://all-proxy:8080" };
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/a", onlyAll), "http://all-proxy:8080/");
  assert.strictEqual(proxy.resolveProxyUrl("http://example.com/a", onlyAll), "http://all-proxy:8080/");

  assert.strictEqual(proxy.resolveProxyUrl("http://example.com/a", env), "http://http-proxy:8080/");
});

test("resolveProxyUrl supports lowercase vars and COLLEX_PROXY override, and bare host:port", () => {
  assert.strictEqual(
    proxy.resolveProxyUrl("https://x.com/", { https_proxy: "127.0.0.1:7890" }),
    "http://127.0.0.1:7890/"
  );
  assert.strictEqual(
    proxy.resolveProxyUrl("https://x.com/", { HTTPS_PROXY: "http://upper:1", https_proxy: "http://lower:2" }),
    "http://upper:1/"
  );
  assert.strictEqual(
    proxy.resolveProxyUrl("https://x.com/", {
      COLLEX_PROXY: "http://explicit:3128",
      HTTPS_PROXY: "http://upper:1",
    }),
    "http://explicit:3128/"
  );
});

test("resolveProxyUrl ignores invalid and unsupported (socks) proxy URLs without throwing", () => {
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/", { HTTPS_PROXY: "socks5://127.0.0.1:1080" }), null);
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/", { HTTPS_PROXY: "http://" }), null);
  assert.strictEqual(proxy.resolveProxyUrl("not a url", { HTTPS_PROXY: "http://127.0.0.1:8080" }), null);
});

test("NO_PROXY rules: exact, subdomain suffix, leading dot, port, IPv6 and wildcard", () => {
  const baseEnv = { HTTPS_PROXY: "http://127.0.0.1:8080", HTTP_PROXY: "http://127.0.0.1:8080" };

  const envDomain = { ...baseEnv, NO_PROXY: "x.com,.twimg.com" };
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/i/api", envDomain), null);
  assert.strictEqual(proxy.resolveProxyUrl("https://api.x.com/graphql/a/B", envDomain), null);
  assert.strictEqual(proxy.resolveProxyUrl("https://pbs.twimg.com/a.jpg", envDomain), null);
  assert.strictEqual(proxy.resolveProxyUrl("https://video.twimg.com/v.mp4", envDomain), null);
  assert.notStrictEqual(proxy.resolveProxyUrl("https://notx.com/a", envDomain), null);
  assert.notStrictEqual(proxy.resolveProxyUrl("https://faketwimg.com/a", envDomain), null);

  assert.strictEqual(
    proxy.resolveProxyUrl("https://api.x.com/graphql", { ...baseEnv, NO_PROXY: "x.com:443" }),
    null
  );
  assert.notStrictEqual(
    proxy.resolveProxyUrl("https://x.com:8443/graphql", { ...baseEnv, NO_PROXY: "x.com:443" }),
    null
  );
  assert.strictEqual(
    proxy.resolveProxyUrl("http://x.com:8080/a", { ...baseEnv, NO_PROXY: "x.com:8080" }),
    null
  );

  assert.strictEqual(
    proxy.resolveProxyUrl("http://[::1]:3000/a", { ...baseEnv, NO_PROXY: "[::1]:3000" }),
    null
  );
  assert.strictEqual(
    proxy.resolveProxyUrl("https://anything.example/", { ...baseEnv, NO_PROXY: "*" }),
    null
  );
  // Lowercase no_proxy: matching a subdomain does not exempt its parent domain
  assert.strictEqual(
    proxy.resolveProxyUrl("https://api.x.com/", { ...baseEnv, no_proxy: "api.x.com" }),
    null
  );
  assert.notStrictEqual(
    proxy.resolveProxyUrl("https://x.com/", { ...baseEnv, no_proxy: "api.x.com" }),
    null
  );
});

test("withProxyOptions caches agents per proxy URL and never mutates caller options", () => {
  const saved = process.env.HTTPS_PROXY;
  const savedNo = process.env.NO_PROXY;
  try {
    process.env.HTTPS_PROXY = "http://127.0.0.1:18080";
    process.env.NO_PROXY = "";
    const opts = { headers: { a: "b" } };
    const a1 = proxy.withProxyOptions("https://x.com/1", opts);
    const a2 = proxy.withProxyOptions("https://x.com/2", opts);
    assert.ok(a1.agent instanceof HttpsProxyAgent);
    assert.strictEqual(a1.agent, a2.agent, "same proxy URL reuses cached agent");
    assert.strictEqual(opts.agent, undefined, "caller options object not mutated");

    process.env.NO_PROXY = "x.com";
    const a3 = proxy.withProxyOptions("https://x.com/3", opts);
    assert.ok(!("agent" in a3));
  } finally {
    if (saved === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = saved;
    if (savedNo === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = savedNo;
  }
});

// ---------------------------------------------------------------------------
// src/twitter.js wiring with mocked https
// ---------------------------------------------------------------------------

test("src/twitter.js GraphQL GET, POST and fetchUserInfo pass HttpsProxyAgent when HTTPS_PROXY is set", async () => {
  const mock = mockHttps((call) => {
    if (call.url.includes("/viewerQuery")) {
      return {
        status: 200,
        json: { data: { viewer: { user_results: { result: { core: { screen_name: "ProxyUser", name: "P" } } } } } },
      };
    }
    if (call.method === "REQUEST") {
      return { status: 200, json: { data: { bookmark_delete: { tweet_results: {} } } } };
    }
    return { status: 200, json: { data: { bookmark_timeline_v2: { timeline: { instructions: [] } } } } };
  });

  process.env.HTTPS_PROXY = "http://127.0.0.1:18081";
  process.env.NO_PROXY = "";

  try {
    const creds = makeCreds();
    await tw.fetchGraphQL(creds, "qidA", "Bookmarks", { count: 1 });
    await tw.postGraphQL(creds, "qidDel", "DeleteBookmark", { tweet_id: "123" });
    const info = await tw.fetchUserInfo(creds);

    assert.strictEqual(info.userHandle, "ProxyUser");
    assert.ok(mock.calls.length >= 3);
    for (const call of mock.calls) {
      assert.ok(call.options.agent instanceof HttpsProxyAgent, `${call.url} must use proxy agent`);
      assert.strictEqual(call.options.agent.proxy.hostname, "127.0.0.1");
      assert.strictEqual(Number(call.options.agent.proxy.port), 18081);
    }
  } finally {
    mock.restore();
  }
});

test("src/twitter.js omits agent option when proxy env is unset", async () => {
  const mock = mockHttps(() => ({ status: 200, json: { data: { bookmark_timeline_v2: { timeline: { instructions: [] } } } } }));
  try {
    await tw.fetchGraphQL(makeCreds(), "qidB", "Bookmarks", { count: 1 });
    assert.strictEqual(mock.calls.length, 1);
    assert.strictEqual(mock.calls[0].options.agent, undefined);
  } finally {
    mock.restore();
  }
});

// ---------------------------------------------------------------------------
// Real socket tests (no mock): prove no silent direct fallback when proxy is down
// ---------------------------------------------------------------------------

test("all twitter.js requests go through proxy and fail fast (ECONNREFUSED) when proxy is unreachable — zero direct bypass", async () => {
  const closedPort = await getClosedPort();
  process.env.HTTPS_PROXY = `http://127.0.0.1:${closedPort}`;
  process.env.HTTP_PROXY = `http://127.0.0.1:${closedPort}`;
  process.env.NO_PROXY = "";

  const creds = makeCreds();

  await assert.rejects(
    tw.fetchGraphQL(creds, "qidC", "Bookmarks", { count: 1 }, { timeoutMs: 5000 }),
    (err) => err.code === "ECONNREFUSED"
  );
  await assert.rejects(
    tw.postGraphQL(creds, "qidDel", "DeleteBookmark", { tweet_id: "123" }),
    (err) => err.code === "ECONNREFUSED"
  );
  await assert.rejects(
    tw.fetchText("https://x.com/saved", { "User-Agent": "test" }, 1024, 5000),
    (err) => err.code === "ECONNREFUSED"
  );

  // fetchUserInfo never throws; {} proves BOTH viewerQuery and legacy verify_credentials
  // failed through the dead proxy instead of connecting directly to X.
  const info = await tw.fetchUserInfo(creds);
  assert.deepStrictEqual(info, {});
});

// ---------------------------------------------------------------------------
// Real local CONNECT proxy tunneling tests (server.js endpoints + proxy auth)
// ---------------------------------------------------------------------------

test("server.js /og tunnels http:// URLs through local CONNECT proxy and honors NO_PROXY bypass", async () => {
  // Local upstream web server that serves OG HTML for any request
  const upstreamServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><html><head><meta property="og:title" content="Proxied OG"><meta property="og:image" content="https://img.example/pic.jpg"></head><body>hi</body></html>');
  });
  await new Promise((r) => upstreamServer.listen(0, "127.0.0.1", r));
  const upstreamPort = upstreamServer.address().port;

  // Proxy intercepts CONNECT for `.invalid` host and tunnels to our local upstream
  // (simulating proxy-side DNS resolution — client never resolves `.invalid`).
  const connectProxy = await startConnectProxy({
    connectUpstream: (_host, port) => {
      assert.strictEqual(port, upstreamPort);
      return net.connect(upstreamPort, "127.0.0.1");
    },
  });

  const tmpDir = makeTempDir();
  const appServer = createServer(0, tmpDir);
  await new Promise((r) => appServer.once("listening", r));
  const appPort = appServer.address().port;

  process.env.HTTP_PROXY = connectProxy.url;
  process.env.HTTPS_PROXY = connectProxy.url;
  process.env.NO_PROXY = "";

  try {
    const targetUrl = `http://collex-og-test.invalid:${upstreamPort}/article-a`;
    const res1 = await httpGetJson(`http://127.0.0.1:${appPort}/og?url=${encodeURIComponent(targetUrl)}`);
    assert.strictEqual(res1.status, 200);
    const og1 = JSON.parse(res1.body);
    assert.strictEqual(og1.title, "Proxied OG");
    assert.strictEqual(og1.domain, "collex-og-test.invalid");
    assert.strictEqual(connectProxy.connections.length, 1, "one CONNECT through proxy");
    assert.strictEqual(connectProxy.connections[0].authority, `collex-og-test.invalid:${upstreamPort}`);

    // Now NO_PROXY bypasses proxy -> direct connection to `.invalid` fails DNS -> null OG,
    // and proxy connection count does not grow.
    process.env.NO_PROXY = "collex-og-test.invalid";
    const targetUrl2 = `http://collex-og-test.invalid:${upstreamPort}/article-b`;
    const res2 = await httpGetJson(`http://127.0.0.1:${appPort}/og?url=${encodeURIComponent(targetUrl2)}`);
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(JSON.parse(res2.body), null, "direct fetch to .invalid must fail DNS (proving bypass)");
    assert.strictEqual(connectProxy.connections.length, 1, "no extra CONNECT after NO_PROXY bypass");
  } finally {
    appServer.closeAllConnections?.();
    await new Promise((r) => appServer.close(r));
    upstreamServer.closeAllConnections?.();
    await new Promise((r) => upstreamServer.close(r));
    await connectProxy.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("proxy credentials in proxy URL are sent as Proxy-Authorization on CONNECT", async () => {
  const expectedAuth = "Basic " + Buffer.from("myuser:mypass").toString("base64");
  const upstreamServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<meta property="og:image" content="https://img.example/auth.jpg">');
  });
  await new Promise((r) => upstreamServer.listen(0, "127.0.0.1", r));
  const upstreamPort = upstreamServer.address().port;

  const connectProxy = await startConnectProxy({
    requireAuthHeader: expectedAuth,
    connectUpstream: () => net.connect(upstreamPort, "127.0.0.1"),
  });

  const tmpDir = makeTempDir();
  const appServer = createServer(0, tmpDir);
  await new Promise((r) => appServer.once("listening", r));
  const appPort = appServer.address().port;

  process.env.HTTP_PROXY = `http://myuser:mypass@127.0.0.1:${connectProxy.port}`;
  process.env.NO_PROXY = "";

  try {
    const targetUrl = `http://collex-auth-test.invalid:${upstreamPort}/authed?1`;
    const res = await httpGetJson(`http://127.0.0.1:${appPort}/og?url=${encodeURIComponent(targetUrl)}`);
    const og = JSON.parse(res.body);
    assert.strictEqual(og.image, "https://img.example/auth.jpg");
    assert.strictEqual(connectProxy.connections[0].headers["proxy-authorization"], expectedAuth);
  } finally {
    appServer.closeAllConnections?.();
    await new Promise((r) => appServer.close(r));
    upstreamServer.closeAllConnections?.();
    await new Promise((r) => upstreamServer.close(r));
    await connectProxy.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("server.js /proxy-image uses HTTPS_PROXY (fails with 504 via dead proxy rather than direct fetch)", async () => {
  const closedPort = await getClosedPort();
  process.env.HTTPS_PROXY = `http://127.0.0.1:${closedPort}`;
  process.env.NO_PROXY = "";

  const tmpDir = makeTempDir();
  const appServer = createServer(0, tmpDir);
  await new Promise((r) => appServer.once("listening", r));
  const appPort = appServer.address().port;

  try {
    const imageUrl = "https://pbs.twimg.com/profile_images/1511460421378707456/RkTTGg8c_bigger.jpg";
    const res = await httpGetJson(`http://127.0.0.1:${appPort}/proxy-image?url=${encodeURIComponent(imageUrl)}`, 6000);
    assert.strictEqual(res.status, 504, `expected 504 from dead proxy, got ${res.status}: ${res.body}`);
  } finally {
    appServer.closeAllConnections?.();
    await new Promise((r) => appServer.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Startup self-healing for stale local proxy env vars
// ---------------------------------------------------------------------------

test("disableUnreachableLoopbackProxy drops dead local proxy and restores direct requests", async () => {
  const closedPort = await getClosedPort();
  process.env.HTTPS_PROXY = `http://127.0.0.1:${closedPort}`;
  process.env.NO_PROXY = "";

  assert.strictEqual(await proxy.disableUnreachableLoopbackProxy(process.env, 500), true);
  assert.strictEqual(process.env.HTTPS_PROXY, undefined);
  assert.strictEqual(proxy.resolveProxyUrl("https://x.com/i/api/graphql/"), null);

  const mock = mockHttps(() => ({
    status: 200,
    json: { data: { bookmark_timeline_v2: { timeline: { instructions: [] } } } },
  }));
  try {
    await tw.fetchGraphQL(makeCreds(), "qidDirect", "Bookmarks", { count: 1 });
    assert.strictEqual(mock.calls[0].options.agent, undefined, "direct connection works");
  } finally {
    mock.restore();
  }
});

test("disableUnreachableLoopbackProxy keeps a live local proxy and a non-loopback proxy", async () => {
  const connectProxy = await startConnectProxy({
    connectUpstream: () => net.connect(80, "127.0.0.1"),
  });
  process.env.HTTPS_PROXY = connectProxy.url;
  process.env.NO_PROXY = "";
  try {
    assert.strictEqual(await proxy.disableUnreachableLoopbackProxy(process.env, 500), false);
    assert.strictEqual(process.env.HTTPS_PROXY, connectProxy.url, "live local proxy untouched");
  } finally {
    await connectProxy.close();
  }

  process.env.HTTPS_PROXY = "http://192.0.2.1:8080";
  assert.strictEqual(await proxy.disableUnreachableLoopbackProxy(process.env, 200), false);
  assert.strictEqual(process.env.HTTPS_PROXY, "http://192.0.2.1:8080", "remote proxy never bypassed");
});

async function main() {
  let passed = 0;
  let failed = 0;

  for (const { name, fn } of tests) {
    // Snapshot and clear proxy env so ambient machine settings never affect tests
    const savedEnv = {};
    for (const key of PROXY_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    proxy._clearProxyCacheForTests();

    try {
      await fn();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${name}`);
      console.error(`    ${err.stack || err.message}`);
    } finally {
      for (const key of PROXY_ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
      proxy._clearProxyCacheForTests();
    }
  }

  console.log(`\nProxy tests: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
