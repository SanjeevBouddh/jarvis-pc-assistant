"""Jarvis's AI brain: answers anything the fixed commands in server.py do not cover.

Uses the Claude API through the official `anthropic` package. Credentials come from
the ANTHROPIC_API_KEY environment variable, an `ant auth login` sign-in, or the
api-key.txt file next to this script (never from code).
"""
import os
import threading
import time
from datetime import datetime
from pathlib import Path

KEY_FILE = Path(__file__).resolve().parent / "api-key.txt"
MODEL = "claude-opus-5-5"
MAX_TURNS = 12          # after this many exchanges the conversation starts afresh
IDLE_RESET = 10 * 60    # ...and also after ten quiet minutes

SYSTEM = """You are Jarvis, a voice assistant running on the user's Windows PC. Your reply is read \
aloud by a speech synthesiser and shown as one caption line, so write for the ear: plain spoken \
sentences, no markdown, no lists, no emoji, no URLs, and numbers the way a person would say them.

Keep it short. Most answers are one or two sentences; go to four only when the question needs an \
explanation. Give the answer first. Address the user as "sir" now and then, with the calm, dry, \
courteous manner of a British butler, and never overdo it.

You cannot see the screen, browse the web or control the PC from here; separate built-in commands \
handle the clock, weather, timers, notes, opening apps and sites, searching and volume. If the user \
asks for live information you cannot know (news, scores, prices), say so briefly and suggest they \
say "search for" followed by the topic. The speech recogniser sometimes mishears words, so read the \
request charitably and answer the most likely meaning."""

_lock = threading.Lock()
_client = None
_history = []
_last_used = 0.0


def _load_key_file():
    """Let a key pasted into api-key.txt work without setting an environment variable."""
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN"):
        return
    try:
        lines = KEY_FILE.read_text(encoding="utf-8-sig").splitlines()
    except OSError:
        return
    for line in lines:
        line = line.strip()
        if line and not line.startswith("#"):
            os.environ["ANTHROPIC_API_KEY"] = line
            return


def warm_up():
    """Load the (slow to import) AI package ahead of the first question."""
    try:
        import anthropic  # noqa: F401
    except ImportError:
        pass


def ask(text, city=None):
    """Return a short spoken answer to `text`."""
    global _client, _history, _last_used
    try:
        import anthropic
    except ImportError:
        return "My thinking module is not installed, sir. Run: pip install anthropic."

    with _lock:
        _load_key_file()
        now = time.time()
        if now - _last_used > IDLE_RESET or len(_history) >= MAX_TURNS * 2:
            _history = []  # start a new conversation rather than trimming the old one
        _last_used = now
        system = SYSTEM + f"\n\nIt is {datetime.now().strftime('%A, %d %B %Y, %I:%M %p')}."
        if city:
            system += f" The user's home city is {city}."
        messages = _history + [{"role": "user", "content": text}]
        try:
            if _client is None:
                _client = anthropic.Anthropic(timeout=45.0, max_retries=1)
            response = _client.beta.messages.create(
                model=MODEL,
                max_tokens=16000,
                system=system,
                output_config={"effort": "low"},  # spoken answers: quick beats exhaustive
                # If the model declines a request, the API retries it on a fallback model.
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                messages=messages,
            )
        except anthropic.AuthenticationError:
            _client = None
            return "My API key was rejected, sir. Please check the api-key file in my folder."
        except anthropic.PermissionDeniedError:
            return "My API key is not allowed to do that, sir."
        except anthropic.RateLimitError:
            return "I am being rate limited, sir. Give me a moment and ask again."
        except anthropic.BadRequestError as e:
            _history = []
            print("brain: bad request:", e.message)
            return "That request was not accepted, sir. Please try asking again."
        except anthropic.APIStatusError as e:
            print("brain: API error", e.status_code, e.message)
            return "The thinking service is having trouble, sir. Try again shortly."
        except anthropic.APIConnectionError:
            return "I cannot reach the thinking service, sir. Please check the internet connection."
        except Exception as e:  # most often: no key or sign-in found at all
            _client = None
            print("brain:", repr(e))
            return ("I need an API key before I can answer open questions, sir. "
                    "Paste it into the api-key file in my folder and ask again.")

        if response.stop_reason == "refusal":
            return "I am not able to help with that one, sir."
        answer = " ".join(b.text.strip() for b in response.content if b.type == "text").strip()
        if not answer:
            return "I have nothing to say to that, sir."
        # Keep the whole reply (not just its text) so the next turn continues the same conversation.
        _history = messages + [{"role": "assistant", "content": response.content}]
        return answer
