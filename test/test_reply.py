"""Запасной автоответ, команда и запись файлов. Сеть и ключ не нужны."""
import importlib.util
import json
import os
import pathlib
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
TMP = tempfile.mkdtemp(prefix="wx-receiver-")
os.environ["WX_OUTPUT_DIR"] = TMP
os.environ["WX_REPLY_PROVIDER"] = "fallback"
os.environ.pop("WX_REPLY_API_KEY", None)
os.environ.pop("OPENAI_API_KEY", None)
os.environ.pop("WX_REPLY_COMMAND", None)
os.environ["WX_REPLY_CONFIG"] = str(ROOT / "reply_config.missing.json")

spec = importlib.util.spec_from_file_location("local_receiver", ROOT / "local_receiver.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def reply(text, context=None, sender="Alice"):
    return mod.generate_reply({
        "selfName": "Sergey",
        "chat": "Group X",
        "isGroup": True,
        "sender": sender,
        "text": text,
        "context": context or [],
    })


ru = reply("@Sergey как дела?")
assert ru["source"] == "fallback", ru
assert "как дела" in ru["text"]
assert "@" not in ru["text"]
assert "Привет" in ru["text"]

zh = reply("@Sergey 你好吗")
assert "收到" in zh["text"]
assert "@" not in zh["text"]

en = reply("@Sergey are you there")
assert "Hi" in en["text"] or "Saw" in en["text"]
assert "@" not in en["text"]

ctx = reply("@Sergey", context=[
    {"direction": "incoming", "sender": "Alice", "text": "Нужна помощь с отчётом"},
])
assert "отчёт" in ctx["text"] or "отч" in ctx["text"]
assert "Привет" in ctx["text"] or "Увидел" in ctx["text"]

secret = "sk-test-secret-value"
os.environ["WX_REPLY_PROVIDER"] = "openai"
os.environ["WX_REPLY_API_KEY"] = secret
os.environ["WX_REPLY_BASE_URL"] = "http://127.0.0.1:9"
failed = reply("@Sergey как дела?")
blob = json.dumps(failed, ensure_ascii=False)
assert secret not in blob
assert failed["source"] == "fallback"
assert "openai" in failed["reason"]
status = mod.reply_status()
assert status["keyConfigured"] is True
assert secret not in json.dumps(status)

os.environ["WX_REPLY_PROVIDER"] = "command"
os.environ["WX_REPLY_COMMAND"] = sys.executable + " -c " + json.dumps(
    "import sys; sys.stdout.write('@Sergey коротко')"
)
cmd = reply("@Sergey вопрос")
assert cmd["source"] == "command", cmd
assert cmd["text"] == "коротко"
assert "@" not in cmd["text"]

os.environ["WX_REPLY_PROVIDER"] = "fallback"
payload = {
    "source": "wx.qq.com",
    "exportedAt": "2026-12-11T00:00:00Z",
    "account": "Sergey",
    "openChat": "Sergei 西戈",
    "messageCount": 1,
    "chatList": [{"name": "Sergei 西戈", "active": True}],
    "chats": {
        "Sergei 西戈": [{
            "seq": 1, "msgId": "1", "direction": "incoming", "sender": "Sergei 西戈",
            "timeLabel": "17:40", "type": "text", "text": "Привет", "isGroup": False,
            "firstSeenAt": "2026-12-11T00:00:00Z", "updatedAt": None,
        }]
    },
    "chatReads": [{"name": "Sergei 西戈", "readAt": "2026-12-11T00:00:00Z", "status": "ok", "messageCount": 1, "newMessages": 1}],
    "autoReplies": [{"ok": True, "chat": "Group X", "replyText": "Привет!", "at": "2026-12-11T00:00:01Z", "status": "sent"}],
}
saved = mod.save_payload(payload)
chat_file = pathlib.Path(TMP) / "chats" / "Sergei 西戈.json"
assert chat_file.is_file()
stored = json.loads(chat_file.read_text(encoding="utf-8"))
assert stored["messages"][0]["text"] == "Привет"
assert stored["messages"][0]["seq"] == 1
main = json.loads((pathlib.Path(TMP) / "wechat-messages.json").read_text(encoding="utf-8"))
assert main["chats"]["Sergei 西戈"][0]["msgId"] == "1"
assert main["account"] == "Sergey"
reads = json.loads((pathlib.Path(TMP) / "chat-reads.json").read_text(encoding="utf-8"))
assert reads[0]["name"] == "Sergei 西戈"
replies = json.loads((pathlib.Path(TMP) / "auto-replies.json").read_text(encoding="utf-8"))
assert replies[0]["replyText"] == "Привет!"
text = (pathlib.Path(TMP) / "wechat-messages.txt").read_text(encoding="utf-8")
assert "Какие чаты прочитаны" in text
assert "Автоответы" in text
assert saved["messageCount"] == 1

print("test_reply ok", TMP)
