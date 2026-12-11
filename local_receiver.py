#!/usr/bin/env python3
"""
Локальный приёмник для расширения «WeChat Web: чтение сообщений».

Расширение отправляет сюда (POST http://127.0.0.1:8765/save) уже прочитанные
сообщения, а приёмник записывает их в папку output/:
  output/wechat-messages.json          — все сообщения, по чатам
  output/wechat-messages.txt           — то же в читаемом виде
  output/chats/<чат>.json|.txt         — отдельно по каждому чату

Приёмник слушает только 127.0.0.1, принимает запросы только от расширения
Chrome (Origin: chrome-extension://...) и не обращается к WeChat.
"""
import json
import os
import re
import sys
import tempfile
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
    return "\n".join(lines)


def save_payload(payload: dict) -> dict:
    atomic_write(os.path.join(OUT, "wechat-messages.json"), json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    atomic_write(os.path.join(OUT, "wechat-messages.txt"), all_text(payload))
    chats = payload.get("chats") or {}
    for chat, msgs in chats.items():
        base = os.path.join(OUT, "chats", safe_name(chat))
        atomic_write(base + ".json", json.dumps({"chat": chat, "messages": msgs}, ensure_ascii=False, indent=2) + "\n")
        atomic_write(base + ".txt", chat_text(chat, msgs))
    return {"ok": True, "messageCount": payload.get("messageCount", 0), "chats": list(chats.keys()), "outputDir": OUT}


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
            return self._send(200, {"ok": True, "outputDir": OUT})
        self._send(404, {"ok": False})

    def do_POST(self):
        if not self._origin_ok():
            return self._send(403, {"ok": False, "error": "forbidden origin"})
        if self.path.rstrip("/") != "/save":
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
            res = save_payload(payload)
        except Exception as e:
            return self._send(400, {"ok": False, "error": str(e)})
        stamp = datetime.now(TZ).strftime("%H:%M:%S")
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
