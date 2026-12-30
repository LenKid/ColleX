// Minimal offline mock for Node's `https.get` / `https.request` used by src/twitter.js.
const https = require("https");
const { EventEmitter } = require("events");

class FakeClientRequest extends EventEmitter {
  constructor() {
    super();
    this._chunks = [];
    this._ended = false;
    this._destroyed = false;
  }
  write(chunk) { this._chunks.push(Buffer.from(chunk)); return true; }
  setTimeout() { return this; }
  setHeader() {}
  getHeader() { return undefined; }
  destroy(err) {
    this._destroyed = true;
    if (err) setImmediate(() => this.emit("error", err));
  }
  flushHeaders() {}
  end(cb) {
    if (this._ended) return;
    this._ended = true;
    if (typeof cb === "function") cb();
  }
}

function mockHttps(handler) {
  const origGet = https.get;
  const origRequest = https.request;
  const calls = [];

  const run = (method, url, options, cb) => {
    const req = new FakeClientRequest();
    const opts = typeof options === "function" ? {} : (options || {});
    const callback = typeof options === "function" ? options : cb;

    const start = async () => {
      const body = req._chunks.map((b) => b.toString("utf8")).join("");
      const call = { method, url: String(url), options: opts, body, jsonBody: null };
      try { call.jsonBody = body ? JSON.parse(body) : null; } catch {}
      calls.push(call);

      let result;
      try {
        result = await handler(call);
      } catch (err) {
        result = { error: err };
      }
      if (req._destroyed && !result?.error) return;

      if (!result || result.error) {
        const err = result?.error || new Error("Mock network error");
        setImmediate(() => { if (!req._destroyed) req.emit("error", err); });
        return;
      }

      const res = new EventEmitter();
      res.statusCode = result.status ?? 200;
      res.headers = result.headers || { "content-type": "application/json" };
      res.setEncoding = () => {};
      res.resume = () => {};
      res.pause = () => {};
      res.unref = () => {};

      const payload = typeof result.body === "string"
        ? result.body
        : JSON.stringify(result.json ?? result.body ?? {});

      callback(res);
      setImmediate(() => {
        res.emit("data", payload);
        res.emit("end");
        setImmediate(() => res.emit("close"));
      });
    };

    const origEnd = req.end.bind(req);
    req.end = (cb) => {
      if (req._ended) return;
      origEnd(cb);
      setImmediate(start);
    };

    return req;
  };

  https.get = (url, options, cb) => {
    const req = run("GET", url, options, cb);
    req.end();
    return req;
  };
  https.request = (url, options, cb) => run("REQUEST", url, options, cb);

  return {
    calls,
    restore() {
      https.get = origGet;
      https.request = origRequest;
    },
  };
}

module.exports = { mockHttps };
