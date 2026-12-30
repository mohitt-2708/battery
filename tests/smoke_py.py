"""Smoke tests for server.py: spawn on an ephemeral port and validate behaviour."""
import json, os, re, subprocess, sys, time, urllib.error, urllib.request

env = dict(os.environ, PORT="0", HOST="127.0.0.1")
proc = subprocess.Popen([sys.executable, "server.py"], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
try:
    line = proc.stdout.readline()
    m = re.search(r"127\.0\.0\.1:(\d+)", line)
    assert m, line
    base = "http://127.0.0.1:" + m.group(1)
    passed = 0
    def req(path, method="GET", body=None, ctype="application/json"):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(base + path, data=data, method=method, headers={"Content-Type": ctype})
        try:
            with urllib.request.urlopen(r, timeout=10) as resp:
                return resp.status, resp.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()
    def check(name, cond):
        global passed
        assert cond, name
        passed += 1; print("ok -", name)
    s, b = req("/api/health"); check("health", s == 200 and json.loads(b)["ok"])
    s, b = req("/"); check("index", s == 200 and "Battery" in b)
    for p in ["/.env", "/data/db.json", "/server.py", "/%2e%2e/.env"]:
        s, b = req(p); check("static blocked " + p, s in (400, 403, 404))
    for payload in [None, {}, {"url": "http://api.openai.com"}, {"url": "https://evil.example.com"}, {"url": "https://api.openai.com", "method": "TRACE"}]:
        s, b = req("/api/proxy", "POST", payload); check("proxy rejects " + str(payload), s in (400, 403))
    for payload in [None, {}, {"id": "bad/id", "messages": []}, {"id": "ok", "messages": [1]}]:
        s, b = req("/api/chats", "POST", payload); check("chat rejects " + str(payload), s == 400)
    cid = "py-smoke-" + str(int(time.time() * 1000))
    s, b = req("/api/chats", "POST", {"id": cid, "messages": ["hi"]}); check("chat create", s in (200, 201))
    s, b = req("/api/chats/" + cid, "DELETE"); check("chat delete", s == 200)
    status = 0
    for i in range(70):
        status, b = req("/api/proxy", "POST", {})
        if status == 429: break
    check("proxy rate limit", status == 429)
    print("smoke_py:", passed, "checks passed")
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except subprocess.TimeoutExpired: proc.kill()
