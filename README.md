# Jarvis PC assistant

A voice, clap and hand-gesture assistant for a Windows PC. It runs as a small local web page: your webcam fills the screen, floating panels sit on top, and you move them by pinching in the air.

## What it does

- **Voice:** say "Jarvis" and a command. It answers aloud.
- **Claps:** one clap wakes it (then just speak); two quick claps put it to sleep.
- **Hands:** pinch thumb and index finger on a panel to drag it, on a button to press it, and drag a panel off the screen to close it.
- **Commands:** time and date, weather, timers, notes, sums, system status, opening apps and websites from a fixed list, Google and YouTube search, PC volume.
- **Open questions (optional):** anything else is answered by the Claude API if you add a key.

## Requirements

- Windows 10 or 11
- Python 3.10 or newer
- Chrome or Edge, a webcam and a microphone
- Internet (speech recognition and the hand-tracking model load online)

## Run it

Double-click `Start Jarvis.bat`, or:

```
python server.py
```

Press **Start** in the window that opens and allow the camera and microphone. Say "Jarvis, help" to see every command.

## Open questions (optional)

```
pip install anthropic
```

Then create a file named `api-key.txt` next to `server.py` and paste a Claude API key into it (or set the `ANTHROPIC_API_KEY` environment variable). The key is paid per use. `api-key.txt` is git-ignored; never commit it.

## How it works

| File | Job |
|---|---|
| `server.py` | Local server on `127.0.0.1:8765`. Turns a sentence into an action. Standard library only. |
| `brain.py` | Sends whatever the fixed commands do not cover to the Claude API. |
| `web/app.js` | Speech recognition (Web Speech API), spoken replies, clap detection, MediaPipe hand tracking, panels. |
| `web/style.css`, `web/index.html` | The display. |

The server only listens on this PC and only starts apps from the fixed list in `server.py`.

## Status

A personal project, still being tuned. Pinch and clap sensitivity were set on one laptop and may need adjusting on yours: see `PINCH_ON`, `PINCH_OFF` and `CLAP` in `web/app.js`.
