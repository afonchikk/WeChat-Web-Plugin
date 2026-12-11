#!/usr/bin/env python3
"""
Локальный приёмник для расширения «WeChat Web: чтение сообщений».

POST http://127.0.0.1:8765/save  — уже прочитанные сообщения, файлы в output/:
  output/wechat-messages.json          — все сообщения, по чатам
  output/wechat-messages.txt           — то же в читаемом виде
  output/chats/<чат>.json|.txt         — отдельно по каждому чату
  output/chat-reads.json               — какие чаты прочитаны и когда
  output/auto-replies.json             — последние автоответы

POST http://127.0.0.1:8765/reply — текст автоответа на упоминание.
Ключ модели читается из переменной окружения или из reply_config.json
(файл в .gitignore). В репозиторий ключ не кладётся. Если ключа нет,
приёмник отвечает коротким запасным текстом на языке сообщения.

Приёмник слушает только 127.0.0.1 и не обращается к WeChat.
"""
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from datetime import datetime, timezone, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT = int(os.environ.get("WX_RECEIVER_PORT", "8765"))
BASE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("WX_OUTPUT_DIR", os.path.join(BASE, "output"))
MAX_BODY = 50 * 1024 * 1024
TZ = timezone(timedelta(hours=8))


def safe_name(name: str) -> str:
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", name or "").strip(" .")
    return (name or "chat")[:80]


def atomic_write(path: str, text: str) -> None:
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-", suffix=".part")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def fmt_seen(iso: str) -> str:
    if not iso:
        return ""
    try:
        dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
        return dt.astimezone(TZ).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return iso


def message_line(m: dict) -> str:
    d = m.get("direction")
    if d == "outgoing":
        who = "я" + (f" ({m.get('sender')})" if m.get("sender") else "")
    elif d == "system":
        who = "система"
    else:
        who = m.get("sender") or "?"
    t = m.get("timeLabel") or "?"
    text = (m.get("text") or "").replace("\n", "\n    ")
    typ = m.get("type") or ""
    suffix = f"  <{typ}>" if typ and typ != "text" else ""
    return f"[{t}] {who}: {text}{suffix}"


def chat_text(chat: str, msgs: list) -> str:
    lines = [f"Чат: {chat}", f"Сообщений: {len(msgs)}", ""]
    lines += [message_line(m) for m in msgs]
    return "\n".join(lines) + "\n"


def reads_text(payload: dict) -> str:
    reads = payload.get("chatReads") or []
    if not reads:
        return ""
    lines = ["Какие чаты прочитаны:"]
    for r in reads[-80:]:
        when = fmt_seen(r.get("readAt"))
        lines.append(
            f"  - {when} | {r.get('name') or '?'} | {r.get('status') or '?'} | "
            f"сообщений на экране: {r.get('messageCount', 0)}, новых: {r.get('newMessages', 0)}"
        )
    return "\n".join(lines)


def replies_text(payload: dict) -> str:
    rows = payload.get("autoReplies") or []
    if not rows:
        return ""
    lines = ["Автоответы:"]
    for r in rows[:30]:
        mark = "отправлен" if r.get("ok") else (r.get("status") or "не отправлен")
        lines.append(
            f"  - {fmt_seen(r.get('at'))} [{mark}] {r.get('chat') or '?'}: "
            f"{(r.get('replyText') or '').replace(chr(10), ' ')}"
        )
    return "\n".join(lines)


def all_text(payload: dict) -> str:
    lines = [
        "Сообщения из веб-версии WeChat (wx.qq.com)",
        f"Аккаунт: {payload.get('account') or '?'}",
        f"Выгружено: {fmt_seen(payload.get('exportedAt'))} (UTC+8)",
        f"Всего сообщений: {payload.get('messageCount', 0)}",
        "",
    ]
    chat_list = payload.get("chatList") or []
    if chat_list:
        lines.append("Список чатов:")
        for c in chat_list:
            flags = []
            if c.get("active"):
                flags.append("открыт")
            if c.get("pinned"):
                flags.append("закреплён")
            if c.get("unread"):
                flags.append(f"непрочитано: {c['unread']}")
            fl = f" ({', '.join(flags)})" if flags else ""
            lines.append(f"  - {c.get('name')} | {c.get('time') or ''} | {c.get('preview') or ''}{fl}")
        lines.append("")
    for chat, msgs in (payload.get("chats") or {}).items():
        lines.append(chat_text(chat, msgs))
    extra = [reads_text(payload), replies_text(payload)]
    for block in extra:
        if block:
            lines.append(block)
            lines.append("")
    return "\n".join(lines)


def save_payload(payload: dict) -> dict:
    atomic_write(os.path.join(OUT, "wechat-messages.json"), json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    atomic_write(os.path.join(OUT, "wechat-messages.txt"), all_text(payload))
    chats = payload.get("chats") or {}
    for chat, msgs in chats.items():
        base = os.path.join(OUT, "chats", safe_name(chat))
        atomic_write(base + ".json", json.dumps({"chat": chat, "messages": msgs}, ensure_ascii=False, indent=2) + "\n")
        atomic_write(base + ".txt", chat_text(chat, msgs))
    if "chatReads" in payload:
        atomic_write(os.path.join(OUT, "chat-reads.json"), json.dumps(payload.get("chatReads") or [], ensure_ascii=False, indent=2) + "\n")
    if "autoReplies" in payload:
        atomic_write(os.path.join(OUT, "auto-replies.json"), json.dumps(payload.get("autoReplies") or [], ensure_ascii=False, indent=2) + "\n")
    return {"ok": True, "messageCount": payload.get("messageCount", 0), "chats": list(chats.keys()), "outputDir": OUT}


def detect_lang(text: str) -> str:
    cyr = len(re.findall(r"[А-Яа-яЁё]", text or ""))
    cjk = len(re.findall(r"[\u4e00-\u9fff]", text or ""))
    lat = len(re.findall(r"[A-Za-z]", text or ""))
    if cjk >= cyr and cjk >= lat and cjk > 0:
        return "zh"
    if cyr >= lat and cyr > 0:
        return "ru"
    if lat > 0:
        return "en"
    if cjk > 0:
        return "zh"
    return "en"


def strip_mentions(text: str) -> str:
    # Убираем @токены, чтобы ответ сам не стал новым упоминанием.
    text = re.sub(r"(^|[\s\u2005\u00a0([{\u300c\u300e\"'])@\S+", r"\1", text or "")
    return re.sub(r"[ \t]+", " ", text).strip()


def clip(text: str, n: int = 80) -> str:
    text = re.sub(r"\s+", " ", text or "").strip()
    text = text.replace("«", "").replace("»", "").replace('"', "")
    if len(text) > n:
        return text[: n - 1].rstrip() + "…"
    return text


def sanitize_reply(text: str) -> str:
    text = (text or "").replace("\u200b", "").replace("\u2060", "")
    text = strip_mentions(text)
    text = re.sub(r"\s+", " ", text).strip()
    return text[:500]


def fallback_reply(payload: dict) -> str:
    raw = payload.get("text") or ""
    body = strip_mentions(raw)
    ctx = []
    for m in payload.get("context") or []:
        if m.get("direction") == "outgoing":
            continue
        t = strip_mentions(m.get("text") or "")
        if t:
            ctx.append(t)
    lang_source = body or (ctx[-1] if ctx else raw)
    lang = detect_lang(lang_source)
    snippet = clip(body or (ctx[-1] if ctx else ""))
    if lang == "ru":
        return f"Привет! Увидел: «{snippet}». Сейчас посмотрю." if snippet else "Привет! Я на связи."
    if lang == "zh":
        return f"收到。「{snippet}」我看到了，稍后回复。" if snippet else "收到，我看到了。"
    return f'Hi! Saw this: "{snippet}". I\'ll take a look.' if snippet else "Hi! I'm here."


def load_reply_config() -> dict:
    cfg = {
        "provider": "fallback",
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "apiKeyEnv": "WX_REPLY_API_KEY",
        "command": "",
        "_fileKey": "",
    }
    path = os.environ.get("WX_REPLY_CONFIG", os.path.join(BASE, "reply_config.json"))
    if os.path.isfile(path):
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                for k in ("provider", "model", "baseUrl", "apiKeyEnv", "command"):
                    if data.get(k) not in (None, ""):
                        cfg[k] = str(data[k])
                if data.get("apiKey"):
                    cfg["_fileKey"] = str(data["apiKey"])
        except Exception:
            pass
    for env, key in (
        ("WX_REPLY_PROVIDER", "provider"),
        ("WX_REPLY_MODEL", "model"),
        ("WX_REPLY_BASE_URL", "baseUrl"),
        ("WX_REPLY_API_KEY_ENV", "apiKeyEnv"),
        ("WX_REPLY_COMMAND", "command"),
    ):
        if os.environ.get(env):
            cfg[key] = os.environ[env]
    return cfg


def read_api_key(cfg: dict) -> str:
    env_name = cfg.get("apiKeyEnv") or "WX_REPLY_API_KEY"
    if os.environ.get(env_name):
        return os.environ[env_name]
    if env_name == "WX_REPLY_API_KEY" and os.environ.get("OPENAI_API_KEY"):
        return os.environ["OPENAI_API_KEY"]
    return cfg.get("_fileKey") or ""


def reply_status() -> dict:
    cfg = load_reply_config()
    return {
        "provider": (cfg.get("provider") or "fallback"),
        "keyConfigured": bool(read_api_key(cfg)),
    }


def openai_reply(cfg: dict, payload: dict):
    key = read_api_key(cfg)
    if not key:
        return None
    transcript = []
    for m in (payload.get("context") or [])[-12:]:
        who = m.get("sender") or m.get("direction") or "?"
        transcript.append(f"{who}: {m.get('text') or ''}")
    user = {
        "chat": payload.get("chat") or "",
        "sender": payload.get("sender") or "",
        "mention": payload.get("text") or "",
        "recent": transcript,
    }
    body = {
        "model": cfg.get("model") or "gpt-4o-mini",
        "temperature": 0.4,
        "max_tokens": 200,
        "messages": [
            {
                "role": "system",
                "content": (
                    "You are replying in WeChat as the account owner. Write ONE short natural reply "
                    "in the same language as the message that mentioned them. Use the recent chat context. "
                    "Do not use @mentions. Do not say you are a bot. No quotes around the reply. "
                    "Keep it under 280 characters."
                ),
            },
            {"role": "user", "content": json.dumps(user, ensure_ascii=False)},
        ],
    }
    url = (cfg.get("baseUrl") or "https://api.openai.com/v1").rstrip("/") + "/chat/completions"
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return data["choices"][0]["message"]["content"].strip()
    except (urllib.error.URLError, KeyError, IndexError, TypeError, json.JSONDecodeError, TimeoutError, OSError):
        return None


def command_reply(cfg: dict, payload: dict):
    cmd = (cfg.get("command") or "").strip()
    if not cmd:
        return None
    try:
        argv = shlex.split(cmd)
    except ValueError:
        return None
    if not argv:
        return None
    try:
        proc = subprocess.run(
            argv,
            input=json.dumps({
                "selfName": payload.get("selfName") or "",
                "chat": payload.get("chat") or "",
                "isGroup": bool(payload.get("isGroup")),
                "sender": payload.get("sender") or "",
                "text": payload.get("text") or "",
                "context": payload.get("context") or [],
            }, ensure_ascii=False).encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=20,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    return proc.stdout.decode("utf-8", errors="replace").strip()


def generate_reply(payload: dict) -> dict:
    cfg = load_reply_config()
    provider = (cfg.get("provider") or "fallback").strip().lower()
    produced = None
    source = "fallback"
    reason = ""
    if provider == "openai":
        produced = openai_reply(cfg, payload)
        if produced:
            source = "openai"
        else:
            reason = "openai unavailable, used fallback"
    elif provider == "command":
        produced = command_reply(cfg, payload)
        if produced:
            source = "command"
        else:
            reason = "command failed, used fallback"
    text = sanitize_reply(produced) if produced else ""
    if not text:
        text = fallback_reply(payload)
        source = "fallback"
    return {"ok": True, "text": text, "source": source, "reason": reason}


class Handler(BaseHTTPRequestHandler):
    server_version = "WxLocalReceiver/0.1"

    def _origin_ok(self) -> bool:
        origin = self.headers.get("Origin", "")
        # Запросы без Origin (например, curl для проверки) тоже разрешены: слушаем только localhost
        return origin == "" or origin.startswith("chrome-extension://")

    def _send(self, code: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        origin = self.headers.get("Origin", "")
        if origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        if not self._origin_ok():
            return self._send(403, {"ok": False, "error": "forbidden origin"})
        self.send_response(204)
        origin = self.headers.get("Origin", "")
        if origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()

    def do_GET(self):
        if self.path.rstrip("/") in ("", "/health"):
            status = reply_status()
            return self._send(200, {"ok": True, "outputDir": OUT, "replyProvider": status["provider"], "replyKeyConfigured": status["keyConfigured"]})
        self._send(404, {"ok": False})

    def do_POST(self):
        if not self._origin_ok():
            return self._send(403, {"ok": False, "error": "forbidden origin"})
        path = self.path.rstrip("/")
        if path not in ("/save", "/reply"):
            return self._send(404, {"ok": False})
        try:
            n = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            n = 0
        if n <= 0 or n > MAX_BODY:
            return self._send(400, {"ok": False, "error": "bad length"})
        try:
            payload = json.loads(self.rfile.read(n).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("payload must be an object")
            if path == "/reply":
                res = generate_reply(payload)
            else:
                res = save_payload(payload)
        except Exception as e:
            return self._send(400, {"ok": False, "error": str(e)})
        stamp = datetime.now(TZ).strftime("%H:%M:%S")
        if path == "/reply":
            print(f"[{stamp}] автоответ: source={res.get('source')} chat={payload.get('chat') or '-'}", flush=True)
        else:
            print(f"[{stamp}] сохранено: сообщений {res['messageCount']}, чаты: {', '.join(res['chats']) or '-'}", flush=True)
        self._send(200, res)

    def log_message(self, fmt, *args):
        pass


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--from-file":
        # Записать файлы из ранее скачанного JSON (кнопка «Скачать JSON» в расширении)
        with open(sys.argv[2], encoding="utf-8") as f:
            print(json.dumps(save_payload(json.load(f)), ensure_ascii=False))
        return
    os.makedirs(OUT, exist_ok=True)
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Приёмник запущен: http://{HOST}:{PORT}/save, файлы пишутся в {OUT}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
