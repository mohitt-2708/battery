import json, mimetypes, os, re, threading, time, urllib.error, urllib.parse, urllib.request, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
ROOT_REAL = ROOT.resolve()
DB_PATH = ROOT / "data" / "db.json"
MAX_BODY = 2 * 1024 * 1024
MAX_UPSTREAM = 10 * 1024 * 1024
MAX_CHATS = 500
MAX_MESSAGES = 1000
RATE_LIMIT = 60
RATE_WINDOW = 60
DB_LOCK = threading.Lock()
RATE_LOCK = threading.Lock()
proxy_hits = {}
ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
HEADER_NAME_RE = re.compile(r"^[!#$%&*+.^_`|~0-9A-Za-z-]+$")
PROVIDERS = {
    "generativelanguage.googleapis.com": ("GEMINI_API_KEY", "x-goog-api-key", ""),
    "api.groq.com": ("GROQ_API_KEY", "authorization", "Bearer "),
    "openrouter.ai": ("OPENROUTER_API_KEY", "authorization", "Bearer "),
    "api.anthropic.com": ("ANTHROPIC_API_KEY", "x-api-key", ""),
    "api.openai.com": ("OPENAI_API_KEY", "authorization", "Bearer "),
    "integrate.api.nvidia.com": ("NVIDIA_API_KEY", "authorization", "Bearer "),
    "api.deepseek.com": ("DEEPSEEK_API_KEY", "authorization", "Bearer "),
    "api.mistral.ai": ("MISTRAL_API_KEY", "authorization", "Bearer "),
}
FORBIDDEN_HEADERS = {"host", "content-length", "connection", "cookie", "authorization", "x-api-key", "x-goog-api-key", "api-key", "origin", "referer", "transfer-encoding", "accept-encoding", "proxy-authorization", "te", "trailer", "upgrade"}
BLOCKED_FILES = {"server.js", "server.py", "package.json", "package-lock.json", "db.json"}
BLOCKED_DIRS = {"data", "tests", "node_modules"}
ALLOWED_EXTS = {".html", ".css", ".js", ".json", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".txt", ".md", ".woff", ".woff2"}

def load_env():
    try:
        lines = (ROOT / ".env").read_text(encoding="utf-8").splitlines()
    except OSError:
        return
    for line in lines:
        m = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$", line)
        if not m or m.group(1) in os.environ:
            continue
        v = m.group(2)
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"" + chr(39):
            v = v[1:-1]
        os.environ[m.group(1)] = v

load_env()

class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message

def valid_stored_chat(c):
    return isinstance(c, dict) and isinstance(c.get("id"), str) and bool(ID_RE.match(c["id"])) and isinstance(c.get("messages"), list) and all(isinstance(m, str) for m in c["messages"])

def load_db():
    try:
        db = json.loads(DB_PATH.read_text(encoding="utf-8"))
        if not isinstance(db, dict) or not isinstance(db.get("chats"), list):
            raise ValueError("invalid db shape")
        return {"chats": [c for c in db["chats"] if valid_stored_chat(c)][-MAX_CHATS:]}
    except FileNotFoundError:
        return {"chats": []}
    except Exception as err:
        try:
            DB_PATH.replace(DB_PATH.with_name(DB_PATH.name + ".corrupt-" + str(int(time.time() * 1000))))
        except OSError:
            pass
        print("Ignoring unreadable db.json:", err)
        return {"chats": []}

def save_db(db):
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = DB_PATH.with_name(DB_PATH.name + ".tmp-" + str(os.getpid()) + "-" + uuid.uuid4().hex)
    tmp.write_text(json.dumps(db, indent=2), encoding="utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(DB_PATH)

def validate_chat(data):
    if not isinstance(data, dict):
        raise HttpError(400, "Chat must be a JSON object")
    allowed = {"id", "messages", "title", "provider", "model", "createdAt", "updatedAt"}
    for k in data:
        if k not in allowed:
            raise HttpError(400, "Unknown chat field: " + str(k))
    chat_id = data.get("id", uuid.uuid4().hex)
    if not isinstance(chat_id, str) or not ID_RE.match(chat_id):
        raise HttpError(400, "Chat id must match [A-Za-z0-9._-]{1,128}")
    messages = data.get("messages")
    if not isinstance(messages, list) or len(messages) > MAX_MESSAGES:
        raise HttpError(400, "Chat messages must be an array of at most " + str(MAX_MESSAGES) + " strings")
    for m in messages:
        if not isinstance(m, str) or len(m) > 200000:
            raise HttpError(400, "Each chat message must be a string of at most 200000 characters")
    chat = {"id": chat_id, "messages": list(messages)}
    for k in ("title", "provider", "model"):
        if k in data:
            if not isinstance(data[k], str) or len(data[k]) > 200:
                raise HttpError(400, "Chat " + k + " must be a string of at most 200 characters")
            chat[k] = data[k]
    for k in ("createdAt", "updatedAt"):
        if k in data:
            v = data[k]
            if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0:
                raise HttpError(400, "Chat " + k + " must be a non-negative number")
            chat[k] = v
    chat["updatedAt"] = int(time.time() * 1000)
    chat.setdefault("createdAt", chat["updatedAt"])
    return chat

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

class Handler(BaseHTTPRequestHandler):
    server_version = "Battery/1.0"
    def log_message(self, fmt, *args):
        pass
    def send_json(self, status, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
    def read_json(self):
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if ctype != "application/json":
            raise HttpError(415, "Content-Type must be application/json")
        raw_len = self.headers.get("Content-Length")
        try:
            length = int(raw_len) if raw_len is not None else -1
        except ValueError:
            raise HttpError(400, "Invalid Content-Length")
        if length < 0:
            raise HttpError(411, "Content-Length is required")
        if length > MAX_BODY:
            raise HttpError(413, "Request body too large")
        raw = self.rfile.read(length) if length else b""
        if not raw.strip():
            raise HttpError(400, "JSON body is required")
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            raise HttpError(400, "Invalid JSON body")
    def handle_chats(self, parsed):
        if self.command == "GET" and parsed.path == "/api/chats":
            return self.send_json(200, load_db())
        if self.command == "POST" and parsed.path == "/api/chats":
            chat = validate_chat(self.read_json())
            db = load_db()
            for i, existing in enumerate(db["chats"]):
                if existing["id"] == chat["id"]:
                    chat["createdAt"] = existing.get("createdAt", chat["createdAt"])
                    db["chats"][i] = chat
                    save_db(db)
                    return self.send_json(200, {"ok": True, "chat": chat})
            if len(db["chats"]) >= MAX_CHATS:
                raise HttpError(409, "Chat limit reached")
            db["chats"].append(chat)
            save_db(db)
            return self.send_json(201, {"ok": True, "chat": chat})
        if self.command == "DELETE" and parsed.path.startswith("/api/chats/"):
            chat_id = urllib.parse.unquote(parsed.path[len("/api/chats/"):])
            if not ID_RE.match(chat_id):
                raise HttpError(400, "Invalid chat id")
            db = load_db()
            before = len(db["chats"])
            db["chats"] = [c for c in db["chats"] if c["id"] != chat_id]
            if len(db["chats"]) == before:
                raise HttpError(404, "Chat not found")
            save_db(db)
            return self.send_json(200, {"ok": True})
        raise HttpError(405, "Method not allowed")
    def check_proxy_rate_limit(self):
        now = time.time()
        ip = self.client_address[0] if self.client_address else "unknown"
        with RATE_LOCK:
            hits = [t for t in proxy_hits.get(ip, []) if now - t < RATE_WINDOW]
            if len(hits) >= RATE_LIMIT:
                raise HttpError(429, "Proxy rate limit exceeded")
            hits.append(now); proxy_hits[ip] = hits
            if len(proxy_hits) > 10000:
                proxy_hits.clear()
    def handle_proxy(self):
        self.check_proxy_rate_limit()
        payload = self.read_json()
        if not isinstance(payload, dict):
            raise HttpError(400, "Proxy payload must be a JSON object")
        for k in payload:
            if k not in {"url", "method", "headers", "body"}:
                raise HttpError(400, "Unknown proxy field: " + str(k))
        url = payload.get("url")
        if not isinstance(url, str) or not url or len(url) > 4096:
            raise HttpError(400, "Proxy url must be a non-empty string")
        target = urllib.parse.urlparse(url)
        if target.scheme != "https":
            raise HttpError(400, "Proxy url must use https")
        if target.username or target.password:
            raise HttpError(400, "Proxy url must not contain credentials")
        try:
            port = target.port
        except ValueError:
            raise HttpError(400, "Proxy url is invalid")
        if port not in (None, 443):
            raise HttpError(400, "Proxy url must use the default https port")
        host = (target.hostname or "").lower()
        if host not in PROVIDERS:
            raise HttpError(403, "Proxy host is not allowlisted: " + host)
        method = str(payload.get("method") or "POST").upper()
        if method not in {"GET", "POST", "PUT", "PATCH", "DELETE"}:
            raise HttpError(400, "Proxy method is not allowed")
        raw_headers = payload.get("headers") or {}
        if not isinstance(raw_headers, dict) or len(raw_headers) > 50:
            raise HttpError(400, "Proxy headers must be a JSON object")
        headers = {}
        for name, value in raw_headers.items():
            lower = str(name).lower()
            if not HEADER_NAME_RE.match(str(name)):
                raise HttpError(400, "Invalid proxy header name")
            if not isinstance(value, str) or len(value) > 8192 or "\r" in value or "\n" in value:
                raise HttpError(400, "Invalid proxy header value")
            if lower not in FORBIDDEN_HEADERS:
                headers[lower] = value
        body = payload.get("body")
        if body is not None and not isinstance(body, str):
            raise HttpError(400, "Proxy body must be a string")
        if method == "GET" and body:
            raise HttpError(400, "GET proxy requests must not have a body")
        env_name, header_name, prefix = PROVIDERS[host]
        server_key = os.environ.get(env_name)
        if server_key and not any(k.lower() == header_name.lower() for k in headers):
            headers[header_name] = prefix + server_key
        request = urllib.request.Request(url, data=body.encode("utf-8") if body else None, headers=headers, method=method)
        opener = urllib.request.build_opener(NoRedirect)
        try:
            with opener.open(request, timeout=120) as response:
                status = response.status
                raw = response.read(MAX_UPSTREAM + 1)
        except urllib.error.HTTPError as err:
            status = err.code
            raw = err.read(MAX_UPSTREAM + 1)
            if 300 <= status < 400:
                raise HttpError(502, "Upstream redirect was not followed")
        except TimeoutError:
            raise HttpError(504, "Upstream provider timed out")
        except Exception:
            raise HttpError(502, "Upstream provider request failed")
        if len(raw) > MAX_UPSTREAM:
            raise HttpError(502, "Upstream response too large")
        text = raw.decode("utf-8", errors="replace")
        if not text:
            return self.send_json(200 if status == 204 else status, {"ok": 200 <= status < 300})
        try:
            return self.send_json(status, json.loads(text))
        except Exception:
            return self.send_json(status, {"error": "Upstream returned non-JSON", "body": text[:2000]})
    def handle_static(self, parsed):
        if self.command not in ("GET", "HEAD"):
            raise HttpError(405, "Method not allowed")
        decoded = urllib.parse.unquote(parsed.path)
        if chr(0) in decoded or "\\" in decoded:
            raise HttpError(400, "Invalid path")
        if decoded == "/":
            decoded = "/index.html"
        segments = [s for s in decoded.split("/") if s]
        if not segments or any(s in (".", "..") or s.startswith(".") for s in segments):
            raise HttpError(403, "Forbidden")
        if segments[0].lower() in BLOCKED_DIRS:
            raise HttpError(403, "Forbidden")
        if len(segments) == 1 and segments[0].lower() in BLOCKED_FILES:
            raise HttpError(403, "Forbidden")
        ext = Path(segments[-1]).suffix.lower()
        if ext not in ALLOWED_EXTS:
            raise HttpError(404, "Not found")
        candidate = (ROOT_REAL / Path(*segments)).resolve()
        if ROOT_REAL not in candidate.parents:
            raise HttpError(403, "Forbidden")
        if not candidate.is_file():
            raise HttpError(404, "Not found")
        data = candidate.read_bytes()
        ctype = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype == "application/json":
            ctype += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache" if ext == ".html" else "public, max-age=3600")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)
    def route(self):
        try:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/health":
                if self.command != "GET":
                    raise HttpError(405, "Method not allowed")
                return self.send_json(200, {"ok": True, "service": "battery"})
            if parsed.path == "/api/proxy":
                if self.command != "POST":
                    raise HttpError(405, "Method not allowed")
                return self.handle_proxy()
            if parsed.path == "/api/chats" or parsed.path.startswith("/api/chats/"):
                with DB_LOCK:
                    return self.handle_chats(parsed)
            if parsed.path.startswith("/api/"):
                raise HttpError(404, "API route not found")
            return self.handle_static(parsed)
        except HttpError as err:
            return self.send_json(err.status, {"error": err.message})
        except (BrokenPipeError, ConnectionResetError):
            return None
        except Exception as err:
            print("Internal error:", err)
            return self.send_json(500, {"error": "Internal server error"})
    do_GET = route
    do_HEAD = route
    do_POST = route
    do_DELETE = route
    do_PUT = route
    do_PATCH = route
    do_OPTIONS = route

if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "3000"))
    if not 0 <= port <= 65535:
        raise SystemExit("Invalid PORT")
    server = ThreadingHTTPServer((host, port), Handler)
    print("Battery running at http://" + host + ":" + str(server.server_address[1]), flush=True)
    server.serve_forever()
