"""Jarvis - local server.

Serves the HUD page and turns spoken commands into actions on this PC.
Standard library only. Listens on 127.0.0.1 only.

Run:  python server.py            (opens the HUD in Chrome)
      python server.py --no-browser
"""
import ast
import ctypes
import json
import operator
import os
import re
import shutil
import subprocess
import sys
import threading
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import brain

ROOT = Path(__file__).resolve().parent
WEB = ROOT / "web"
CONFIG = ROOT / "config.json"
PORT = 8765
URL = f"http://localhost:{PORT}"
ALLOWED_HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
ALLOWED_ORIGINS = {f"http://{h}" for h in ALLOWED_HOSTS}

# ---------------------------------------------------------------- config

def load_config():
    try:
        return json.loads(CONFIG.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_config(cfg):
    CONFIG.write_text(json.dumps(cfg, indent=2), encoding="utf-8")


# ---------------------------------------------------------------- system stats

class FILETIME(ctypes.Structure):
    _fields_ = [("lo", ctypes.c_uint32), ("hi", ctypes.c_uint32)]


class MEMORYSTATUSEX(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_uint32), ("dwMemoryLoad", ctypes.c_uint32),
        ("ullTotalPhys", ctypes.c_uint64), ("ullAvailPhys", ctypes.c_uint64),
        ("ullTotalPageFile", ctypes.c_uint64), ("ullAvailPageFile", ctypes.c_uint64),
        ("ullTotalVirtual", ctypes.c_uint64), ("ullAvailVirtual", ctypes.c_uint64),
        ("ullAvailExtendedVirtual", ctypes.c_uint64),
    ]


class SYSTEM_POWER_STATUS(ctypes.Structure):
    _fields_ = [
        ("ACLineStatus", ctypes.c_ubyte), ("BatteryFlag", ctypes.c_ubyte),
        ("BatteryLifePercent", ctypes.c_ubyte), ("SystemStatusFlag", ctypes.c_ubyte),
        ("BatteryLifeTime", ctypes.c_uint32), ("BatteryFullLifeTime", ctypes.c_uint32),
    ]


_cpu_lock = threading.Lock()
_cpu_last = None
_cpu_value = None


def _cpu_times():
    idle, kernel, user = FILETIME(), FILETIME(), FILETIME()
    ctypes.windll.kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user))
    ft = lambda f: (f.hi << 32) | f.lo
    return ft(idle), ft(kernel) + ft(user)  # kernel time includes idle time


def _cpu_sampler():
    """Sample CPU load once a second so every reader gets a steady figure."""
    global _cpu_last, _cpu_value
    stop = threading.Event()
    while True:
        now = _cpu_times()
        with _cpu_lock:
            if _cpu_last:
                d_idle, d_total = now[0] - _cpu_last[0], now[1] - _cpu_last[1]
                if d_total > 0:
                    _cpu_value = round(max(0.0, min(100.0, 100 * (1 - d_idle / d_total))), 1)
            _cpu_last = now
        stop.wait(1.0)


def get_stats():
    mem = MEMORYSTATUSEX()
    mem.dwLength = ctypes.sizeof(mem)
    ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(mem))
    power = SYSTEM_POWER_STATUS()
    ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(power))
    disk = shutil.disk_usage(os.environ.get("SystemDrive", "C:") + "\\")
    gb = 1024 ** 3
    return {
        "cpu": _cpu_value,
        "ram": mem.dwMemoryLoad,
        "ram_used_gb": round((mem.ullTotalPhys - mem.ullAvailPhys) / gb, 1),
        "ram_total_gb": round(mem.ullTotalPhys / gb, 1),
        "disk": round(100 * disk.used / disk.total),
        "disk_free_gb": round(disk.free / gb),
        "battery": None if power.BatteryLifePercent == 255 else power.BatteryLifePercent,
        "charging": power.ACLineStatus == 1,
    }


# ---------------------------------------------------------------- actions

APPS = {  # spoken name -> what Windows should start (fixed list, nothing else can be run)
    "notepad": "notepad.exe", "calculator": "calc.exe", "paint": "mspaint.exe",
    "file explorer": "explorer.exe", "explorer": "explorer.exe", "files": "explorer.exe",
    "task manager": "taskmgr.exe", "settings": "ms-settings:", "chrome": "chrome",
    "edge": "msedge", "terminal": "wt.exe", "command prompt": "cmd.exe", "cmd": "cmd.exe",
    "word": "winword", "excel": "excel", "powerpoint": "powerpnt", "camera": "microsoft.windows.camera:",
    "snipping tool": "ms-screenclip:", "photos": "ms-photos:", "store": "ms-windows-store:",
}
SITES = {
    "youtube": "https://www.youtube.com", "gmail": "https://mail.google.com",
    "google": "https://www.google.com", "maps": "https://maps.google.com",
    "google maps": "https://maps.google.com", "whatsapp": "https://web.whatsapp.com",
    "instagram": "https://www.instagram.com", "facebook": "https://www.facebook.com",
    "twitter": "https://x.com", "x": "https://x.com", "github": "https://github.com",
    "claude": "https://claude.ai", "chatgpt": "https://chatgpt.com",
    "gemini": "https://gemini.google.com", "drive": "https://drive.google.com",
    "google drive": "https://drive.google.com", "angel one": "https://www.angelone.in/trade",
    "netflix": "https://www.netflix.com", "amazon": "https://www.amazon.in",
    "flipkart": "https://www.flipkart.com", "calendar": "https://calendar.google.com",
}
PANELS = {
    "clock": "clock", "time": "clock", "system": "system", "system status": "system",
    "status": "system", "weather": "weather", "notes": "notes", "note": "notes",
    "timer": "timer", "help": "help", "commands": "help",
}
NUMBER_WORDS = {
    "a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
    "seven": 7, "eight": 8, "nine": 9, "ten": 10, "fifteen": 15, "twenty": 20,
    "thirty": 30, "forty": 40, "forty five": 45, "fifty": 50, "sixty": 60, "ninety": 90,
}
WEATHER_CODES = {
    0: "clear sky", 1: "mostly clear", 2: "partly cloudy", 3: "overcast", 45: "fog", 48: "fog",
    51: "light drizzle", 53: "drizzle", 55: "heavy drizzle", 61: "light rain", 63: "rain",
    65: "heavy rain", 71: "light snow", 73: "snow", 75: "heavy snow", 80: "rain showers",
    81: "rain showers", 82: "violent showers", 95: "a thunderstorm", 96: "a thunderstorm with hail",
    99: "a thunderstorm with hail",
}


def start_app(target):
    if target.endswith(".exe"):
        subprocess.Popen([target], close_fds=True)
    else:
        os.startfile(target)  # noqa: S606 - target comes from the fixed APPS list


def press_key(vk, times=1):
    for _ in range(times):
        ctypes.windll.user32.keybd_event(vk, 0, 0, 0)
        ctypes.windll.user32.keybd_event(vk, 0, 2, 0)


def fetch_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": "jarvis-local"})
    with urllib.request.urlopen(req, timeout=8) as r:
        return json.loads(r.read().decode("utf-8"))


def weather(city):
    q = urllib.parse.quote(city)
    geo = fetch_json(f"https://geocoding-api.open-meteo.com/v1/search?name={q}&count=1")
    if not geo.get("results"):
        return None
    g = geo["results"][0]
    w = fetch_json(
        "https://api.open-meteo.com/v1/forecast?"
        f"latitude={g['latitude']}&longitude={g['longitude']}"
        "&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m"
        "&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto"
    )
    c = w["current"]
    return {
        "city": g["name"],
        "temp": round(c["temperature_2m"]),
        "feels": round(c["apparent_temperature"]),
        "humidity": round(c["relative_humidity_2m"]),
        "wind": round(c["wind_speed_10m"]),
        "desc": WEATHER_CODES.get(c["weather_code"], "mixed conditions"),
        "high": round(w["daily"]["temperature_2m_max"][0]),
        "low": round(w["daily"]["temperature_2m_min"][0]),
    }


_OPS = {
    ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
    ast.Div: operator.truediv, ast.USub: operator.neg, ast.UAdd: operator.pos,
}


def _calc(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
        return node.value
    if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
        return _OPS[type(node.op)](_calc(node.left), _calc(node.right))
    if isinstance(node, ast.UnaryOp) and type(node.op) in _OPS:
        return _OPS[type(node.op)](_calc(node.operand))
    raise ValueError("unsupported")


def try_math(text):
    t = re.sub(r"^(what is|what's|whats|calculate|compute|how much is)\s+", "", text)
    t = re.sub(r"\bpercent of\b|% of", "/100*", t)
    t = re.sub(r"\b(multiplied by|times|into)\b|(?<=\d)\s*x\s*(?=\d)", "*", t)
    t = re.sub(r"\b(divided by|over|by)\b", "/", t)
    t = re.sub(r"\bplus\b", "+", t)
    t = re.sub(r"\bminus\b", "-", t)
    t = t.replace(",", "").strip(" ?=")
    if not re.fullmatch(r"[\d\s.+\-*/()]+", t) or not re.search(r"\d\s*[+\-*/]\s*\(?\d", t):
        return None
    try:
        value = _calc(ast.parse(t, mode="eval").body)
    except (ValueError, SyntaxError, ZeroDivisionError):
        return None
    return f"{value:,.4f}".rstrip("0").rstrip(".") if isinstance(value, float) else f"{value:,}"


def parse_duration(text):
    """'20 minutes', 'an hour and 5 minutes', 'half an hour' -> seconds (or None)."""
    if "half an hour" in text or "half hour" in text:
        return 1800
    words = "|".join(sorted(NUMBER_WORDS, key=len, reverse=True))
    total = 0
    for num, unit in re.findall(rf"(\d+(?:\.\d+)?|{words})[\s-]*(second|sec|minute|min|hour|hr)", text):
        n = float(num) if num[0].isdigit() else NUMBER_WORDS[num]
        total += n * {"s": 1, "m": 60, "h": 3600}[unit[0]]
    return int(total) or None


def spoken_duration(seconds):
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    parts = [f"{n} {name}{'s' if n != 1 else ''}" for n, name in ((h, "hour"), (m, "minute"), (s, "second")) if n]
    return " and ".join(parts)


# ---------------------------------------------------------------- command brain

def reply(say, *ui):
    return {"say": say, "ui": list(ui)}


def handle(raw):
    text = raw.lower().strip()
    text = re.sub(r"[^\w\s%+\-*/().:']", " ", text)
    text = re.sub(r"\s+", " ", text).strip(" .")
    text = re.sub(r"^(hey |ok |okay )?jarvis\b\s*", "", text)
    text = re.sub(r"^(please |can you |could you |will you |would you |i want you to |i want to )+", "", text)
    text = re.sub(r"\s+please$", "", text)
    cfg = load_config()

    if not text:
        return reply("Yes, sir?")

    # ---- panels and screen
    if re.search(r"\b(close|clear|hide|remove) (all|everything|the screen|screen)\b", text):
        return reply("Clearing the screen, sir.", {"op": "close_all"})
    m = re.match(r"(close|hide|remove) (?:the )?(.+?)(?: panel| window)?$", text)
    if m and m.group(2) in PANELS:
        return reply("Done, sir.", {"op": "close", "panel": PANELS[m.group(2)]})
    if re.search(r"\b(what can you do|help|list of commands|show commands)\b", text):
        return reply("Here is what I can do, sir.", {"op": "open", "panel": "help"})
    if re.search(r"\b(go to sleep|stop listening|mute yourself|sleep mode)\b", text):
        return reply("Going quiet, sir. Tap the mic when you need me.", {"op": "mic", "on": False})

    # ---- timer
    if re.search(r"\b(cancel|stop|clear|delete) (the |my )?timer\b", text):
        return reply("Timer cancelled, sir.", {"op": "timer_cancel"})
    if re.search(r"\b(timer|countdown|remind me in|alarm in)\b", text):
        secs = parse_duration(text)
        if secs:
            return reply(f"Timer set for {spoken_duration(secs)}, sir.", {"op": "timer", "seconds": secs})
        return reply("For how long, sir? Say, for example, timer for five minutes.", {"op": "open", "panel": "timer"})

    # ---- notes
    if re.search(r"\b(clear|delete|erase) (all )?(my |the )?notes\b", text):
        return reply("Notes cleared, sir.", {"op": "notes_clear"})
    m = re.match(r"(?:take a note|make a note|note down|note that|write down|remember that|remember|note)\b[: ]*(?:that |of |to )?(.+)", text)
    if m and m.group(1) not in ("s", "panel"):
        return reply("Noted, sir.", {"op": "note", "text": raw_tail(raw, m.group(1))})

    # ---- weather
    m = re.match(r"(?:set|change|make) my (?:city|location|home city) (?:to|as) (.+)", text)
    if m:
        cfg["city"] = m.group(1).title()
        save_config(cfg)
        return reply(f"Your city is now {cfg['city']}, sir.")
    if re.search(r"\b(weather|temperature|forecast|is it raining|how hot|how cold)\b", text):
        m = re.search(r"\b(?:in|at|for|of)\s+([a-z .'-]+?)(?:\s+(?:today|now|right now|tomorrow))?$", text)
        city = m.group(1).strip() if m else cfg.get("city")
        if not city:
            return reply("Which city, sir? Say, weather in Delhi. Or say, set my city to Delhi, and I will remember it.",
                         {"op": "open", "panel": "weather"})
        try:
            w = weather(city)
        except Exception:  # network trouble
            return reply("I could not reach the weather service, sir.")
        if not w:
            return reply(f"I could not find a place called {city}, sir.")
        return reply(
            f"{w['city']} is at {w['temp']} degrees with {w['desc']}. It feels like {w['feels']}, "
            f"with a high of {w['high']} and a low of {w['low']}.",
            {"op": "open", "panel": "weather", "data": w},
        )

    # ---- time and date
    now = datetime.now()
    if re.search(r"\b(what time|the time|time is it|current time|time now)\b", text) or text == "time":
        return reply(f"It is {now.strftime('%I:%M %p').lstrip('0')}, sir.", {"op": "open", "panel": "clock"})
    if re.search(r"\b(what day|what date|the date|today's date|todays date|which day)\b", text) or text == "date":
        return reply(f"Today is {now.strftime('%A, %d %B %Y').replace(' 0', ' ')}, sir.", {"op": "open", "panel": "clock"})

    # ---- system
    if re.search(r"\b(system status|system report|status report|cpu|memory|ram|battery|disk space|how is the (pc|computer|system))\b", text):
        s = get_stats()
        bits = []
        if s["cpu"] is not None:
            bits.append(f"processor at {round(s['cpu'])} percent")
        bits.append(f"memory at {s['ram']} percent")
        if s["battery"] is not None:
            bits.append(f"battery at {s['battery']} percent" + (", charging" if s["charging"] else ""))
        bits.append(f"{s['disk_free_gb']} gigabytes free on disk")
        return reply("All systems running, sir. " + ", ".join(bits) + ".", {"op": "open", "panel": "system"})

    # ---- volume
    if re.search(r"\b(unmute|mute)\b", text) and "yourself" not in text:
        press_key(0xAD)
        return reply("Done, sir.")
    if re.search(r"\b(volume up|louder|increase (the )?volume|raise (the )?volume|turn it up)\b", text):
        press_key(0xAF, 5)
        return reply("Volume up, sir.")
    if re.search(r"\b(volume down|quieter|softer|decrease (the )?volume|lower (the )?volume|reduce (the )?volume|turn it down)\b", text):
        press_key(0xAE, 5)
        return reply("Volume down, sir.")
    if re.search(r"\b(pause|resume|play)( the)? (music|song|video)\b", text) or text in ("pause", "resume"):
        press_key(0xB3)
        return reply("Done, sir.")
    if re.search(r"\bnext (song|track)\b", text):
        press_key(0xB0)
        return reply("Next track, sir.")

    # ---- search and play
    m = re.match(r"play (.+?)(?: on youtube)?$", text)
    if m:
        webbrowser.open("https://www.youtube.com/results?search_query=" + urllib.parse.quote(m.group(1)))
        return reply(f"Pulling up {m.group(1)} on YouTube, sir.")
    m = re.match(r"(?:search youtube for|youtube search|search on youtube for|find on youtube) (.+)", text)
    if m:
        webbrowser.open("https://www.youtube.com/results?search_query=" + urllib.parse.quote(m.group(1)))
        return reply(f"Searching YouTube for {m.group(1)}, sir.")
    m = re.match(r"(?:search for|search|google|look up|find) (.+)", text)
    if m:
        webbrowser.open("https://www.google.com/search?q=" + urllib.parse.quote(m.group(1)))
        return reply(f"Searching for {m.group(1)}, sir.")

    # ---- open things
    m = re.match(r"(?:open|launch|start|show|bring up|pull up|run|go to)(?: me)?(?: the| my| up)? (.+?)(?: panel| app| window| website)?$", text)
    if m:
        name = m.group(1).strip()
        if name in PANELS:
            return reply("Right away, sir.", {"op": "open", "panel": PANELS[name]})
        if name in APPS:
            try:
                start_app(APPS[name])
            except OSError:
                return reply(f"I could not start {name}, sir. It may not be installed.")
            return reply(f"Opening {name}, sir.")
        if name in SITES:
            webbrowser.open(SITES[name])
            return reply(f"Opening {name}, sir.")
        if re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", name):
            webbrowser.open("https://" + name)
            return reply(f"Opening {name}, sir.")
        return reply(f"I do not know how to open {name} yet, sir.")

    # ---- sums
    answer = try_math(text)
    if answer is not None:
        return reply(f"That is {answer}, sir.")

    # ---- small talk
    if re.search(r"\b(hello|hi|hey|good (morning|afternoon|evening)|you there|wake up|let's go|lets go)\b", text):
        return reply("At your service, sir.")
    if re.search(r"\b(thank you|thanks|good job|well done|nice work)\b", text):
        return reply("Always a pleasure, sir.")
    if re.search(r"\b(who are you|your name|what are you)\b", text):
        return reply("I am Jarvis, sir. I run on this PC and answer to your voice and your hands.")
    if re.search(r"\bhow are you\b", text):
        return reply("Fully operational, sir.")

    # ---- anything else goes to the AI brain
    return reply(brain.ask(raw.strip(), cfg.get("city")))


def raw_tail(raw, lowered_tail):
    """Return the note text with the user's original capitals where we can find it."""
    i = raw.lower().rfind(lowered_tail)
    return raw[i:].strip(" .") if i >= 0 else lowered_tail


# ---------------------------------------------------------------- http

DIAG = {}  # health report from the page: camera, mic, hands, speed


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(WEB), **kw)

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _host_ok(self):
        if self.headers.get("Host") in ALLOWED_HOSTS:
            return True
        self.send_error(403, "Forbidden")
        return False

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self._host_ok():
            return
        if self.path.split("?")[0] == "/api/stats":
            return self._json(get_stats())
        if self.path.split("?")[0] == "/api/diag":  # what the page last reported about itself
            return self._json(DIAG)
        super().do_GET()

    def do_POST(self):
        if not self._host_ok():
            return
        # Only this page may send commands: other websites cannot forge this header + origin.
        origin = self.headers.get("Origin")
        if (origin and origin not in ALLOWED_ORIGINS) or self.headers.get("X-Jarvis") != "1" \
                or self.path not in ("/api/command", "/api/diag"):
            return self.send_error(403, "Forbidden")
        try:
            length = min(int(self.headers.get("Content-Length", 0)), 4096)
            body = json.loads(self.rfile.read(length) or b"{}")
            if self.path == "/api/diag":
                DIAG.clear()
                DIAG.update({str(k)[:20]: str(v)[:80] for k, v in list(body.items())[:20]})
                DIAG["at"] = datetime.now().strftime("%H:%M:%S")
                return self._json({"ok": True})
            text = str(body.get("text", ""))[:500]
        except (ValueError, AttributeError):
            return self.send_error(400, "Bad request")
        try:
            out = handle(text)
        except Exception as e:  # keep the assistant alive whatever a command does
            print("command failed:", repr(e), file=sys.stderr)
            out = reply("Something went wrong with that one, sir.")
        self._json(out)


class Server(ThreadingHTTPServer):
    allow_reuse_address = False  # on Windows, reuse would let a second copy share the port
    daemon_threads = True


def open_hud():
    env = os.environ
    candidates = [
        Path(env.get("ProgramFiles", "")) / "Google/Chrome/Application/chrome.exe",
        Path(env.get("ProgramFiles(x86)", "")) / "Google/Chrome/Application/chrome.exe",
        Path(env.get("LocalAppData", "")) / "Google/Chrome/Application/chrome.exe",
        Path(env.get("ProgramFiles(x86)", "")) / "Microsoft/Edge/Application/msedge.exe",
    ]
    for exe in candidates:
        if exe.is_file():
            subprocess.Popen([str(exe), f"--app={URL}", "--start-maximized"], close_fds=True)
            return
    webbrowser.open(URL)


def main():
    no_browser = "--no-browser" in sys.argv
    try:
        server = Server(("127.0.0.1", PORT), Handler)
    except OSError:
        print(f"Jarvis is already running on {URL}")
        if not no_browser:
            open_hud()
        return
    threading.Thread(target=_cpu_sampler, daemon=True).start()
    threading.Thread(target=brain.warm_up, daemon=True).start()  # so the first open question is not slow
    print(f"Jarvis is online at {URL}  (close this window to shut it down)")
    if not no_browser:
        open_hud()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
