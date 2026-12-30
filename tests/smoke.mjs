// Smoke tests: spawn server.js on an ephemeral port; validate proxy, static and chat.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["server.js"], { env: { ...process.env, PORT: "0", HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"] });
let stderr = "";
child.stderr.on("data", (d) => { stderr += d; });
const base = await new Promise((resolve, reject) => {
  let out = "";
  const timer = setTimeout(() => reject(new Error("Server did not start: " + out + stderr)), 10000);
  child.stdout.on("data", (d) => {
    out += d;
    const m = out.match(/127\.0\.0\.1:(\d+)/);
    if (m) { clearTimeout(timer); resolve("http://127.0.0.1:" + m[1]); }
  });
  child.on("exit", (code) => { clearTimeout(timer); reject(new Error("Server exited " + code + ": " + stderr)); });
});

let passed = 0;
async function check(name, fn) { try { await fn(); } catch (err) { console.error("child stderr:", stderr); throw err; } passed += 1; console.log("ok - " + name); }
async function json(path, options) { try { return await jsonOnce(path, options); } catch (err) { if (err?.cause?.code !== "UND_ERR_SOCKET") throw err; await new Promise(r => setTimeout(r, 250)); return jsonOnce(path, options); } }
let cookie = '';
async function jsonOnce(path, options) { options = options || {}; options.headers = Object.assign({}, options.headers, cookie ? { cookie } : {});
  const res = await fetch(base + path, { ...options, headers: { connection: 'close', ...(options && options.headers) }, signal: AbortSignal.timeout(10000) });
  const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { res, text, body };
}
function postJson(path, value) {
  return json(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
}

try {
  await check("health", async () => {
    const { res, body } = await json("/api/health");
    assert.equal(res.status, 200); assert.equal(body.ok, true);
  });
  await check("index served", async () => {
    const res = await fetch(base + "/");
    assert.equal(res.status, 200);
    assert.ok((res.headers.get("content-type") || "").includes("text/html"));
    assert.ok((await res.text()).includes("Battery"));
  });
  for (const p of ["/.env", "/.env.example", "/data/db.json", "/server.js", "/server.py", "/package.json", "/tests/smoke.mjs", "/%2e%2e/.env", "/..%2f.env", "/%2e%2e%2f.env"]) {
    await check("static blocked " + p, async () => {
      const res = await fetch(base + p, { headers: { connection: 'close' }, signal: AbortSignal.timeout(10000) });
      assert.ok([400, 403, 404].includes(res.status), p + " returned " + res.status);
      await res.text();
    });
  }
  await check("static method rejected", async () => {
    const res = await fetch(base + "/index.html", { method: "POST", headers: { connection: 'close' }, signal: AbortSignal.timeout(10000) });
    assert.equal(res.status, 405); await res.text();
  });
  const badProxy = [
    null, [], {}, { url: 42 },
    { url: "http://api.openai.com/v1/models" },
    { url: "https://evil.example.com/v1" },
    { url: "https://user:pass@api.openai.com/v1/models" },
    { url: "https://api.openai.com:8443/v1/models" },
    { url: "https://api.openai.com/v1/models", method: "TRACE" },
    { url: "https://api.openai.com/v1/models", headers: [] },
    { url: "https://api.openai.com/v1/models", headers: { "x-test": 1 } },
    { url: "https://api.openai.com/v1/models", body: { a: 1 } },
    { url: "https://api.openai.com/v1/models", method: "GET", body: "x" }
  ];
  for (const [i, payload] of badProxy.entries()) {
    await check("proxy rejects bad payload " + i, async () => {
      const { res, body } = await postJson("/api/proxy", payload);
      assert.ok([400, 403].includes(res.status), "status " + res.status);
      assert.ok(body && body.error);
    });
  }
  await check("proxy method rejected", async () => {
    const { res } = await json("/api/proxy");
    assert.equal(res.status, 405);
  });
  await check("proxy content-type rejected", async () => {
    const res = await fetch(base + "/api/proxy", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
    assert.equal(res.status, 415); await res.text();
  });
  await check('auth signup login session', async () => { const email = 'smoke-' + Date.now() + '@example.com'; const su = await postJson('/api/auth/signup', { name: 'Smoke', email, password: 'password123' }); assert.equal(su.res.status, 201, su.text); assert.ok(cookie.includes('session=')); const me = await json('/api/auth/me'); assert.equal(me.res.status, 200); assert.equal(me.body.user.email, email); const bad = await postJson('/api/auth/login', { email, password: 'wrong-password' }); assert.equal(bad.res.status, 401); });
  const badChats = [null, [], "x", {}, { id: "bad/id", messages: [] }, { id: "ok", messages: "x" }, { id: "ok", messages: [1] }, { id: "ok", messages: [], extra: 1 }, { id: "ok", messages: [], title: 3 }];
  for (const [i, payload] of badChats.entries()) {
    await check("chat rejects bad payload " + i, async () => {
      const { res, body } = await postJson("/api/chats", payload);
      assert.equal(res.status, 400); assert.ok(body && body.error);
    });
  }
  const chatId = "smoke-" + Date.now();
  await check("chat create, update, list, delete", async () => {
    let r = await postJson("/api/chats", { id: chatId, messages: ["hello"] });
    assert.ok([200, 201].includes(r.res.status));
    r = await postJson("/api/chats", { id: chatId, messages: ["hello", "world"] });
    assert.equal(r.res.status, 200);
    r = await json("/api/chats");
    const found = r.body.chats.filter((c) => c.id === chatId);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].messages, ["hello", "world"]);
    r = await json("/api/chats/" + chatId, { method: "DELETE" });
    assert.equal(r.res.status, 200);
    r = await json("/api/chats/" + chatId, { method: "DELETE" });
    assert.equal(r.res.status, 404);
  });
  await check("proxy rate limit", async () => {
    let status = 0;
    for (let i = 0; i < 70 && status !== 429; i += 1) {
      const r = await postJson("/api/proxy", {});
      status = r.res.status;
      if (status === 429) assert.ok(r.res.headers.get("retry-after"));
    }
    assert.equal(status, 429);
  });
  await check("unknown api route", async () => {
    const { res } = await json("/api/nope");
    assert.equal(res.status, 404);
  });
  console.log("smoke: " + passed + " checks passed");
} finally {
  child.kill("SIGTERM");
}
