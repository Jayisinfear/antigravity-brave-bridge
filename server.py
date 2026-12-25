"""
Antigravity Brave Bridge MCP Server
Bridges MCP tool calls (stdio) to a local Brave/Chromium MV3 extension over
an authenticated loopback WebSocket (127.0.0.1:9333 by default).
"""

import asyncio
import base64
import binascii
import hmac
import json
import os
import re
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, FrozenSet, Optional

from mcp.server.mcpserver import MCPServer
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

BASE_DIR = Path(__file__).parent.resolve()
TOKEN_FILE = BASE_DIR / "bridge_token.txt"
SCREENSHOT_DIR = BASE_DIR / "screenshots"
WS_HOST = "127.0.0.1"
MAX_WS_MESSAGE_BYTES = 16 * 1024 * 1024  # 16 MB for PNG screenshots
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
_EXT_ORIGIN_RE = re.compile(r"chrome-extension://([a-p]{32})")
_EXT_ID_RE = re.compile(r"[a-p]{32}")

app = MCPServer("brave-bridge")


def _parse_port(raw: str) -> int:
    try:
        port = int(raw)
    except ValueError as exc:
        raise RuntimeError(f"Invalid BRAVE_BRIDGE_PORT value: {raw!r}") from exc
    if not (1 <= port <= 65535):
        raise RuntimeError(f"BRAVE_BRIDGE_PORT must be between 1 and 65535, got {port}.")
    return port


def _parse_allowed_extension_ids(raw: str) -> FrozenSet[str]:
    if not raw.strip():
        return frozenset()
    ids = frozenset(part.strip() for part in raw.split(",") if part.strip())
    invalid = sorted(ext_id for ext_id in ids if not _EXT_ID_RE.fullmatch(ext_id))
    if invalid:
        raise RuntimeError(
            "Invalid BRAVE_BRIDGE_EXTENSION_ID entries (expected 32 lowercase letters a-p): "
            + ", ".join(invalid)
        )
    return ids


WS_PORT = _parse_port(os.environ.get("BRAVE_BRIDGE_PORT", "9333"))
ALLOWED_EXTENSION_IDS = _parse_allowed_extension_ids(
    os.environ.get("BRAVE_BRIDGE_EXTENSION_ID", "")
)


def _load_token() -> str:
    if not TOKEN_FILE.is_file():
        raise RuntimeError(
            f"Missing bridge token file: {TOKEN_FILE}. "
            "Run 'python setup.py' first to generate a token and extension/config.js."
        )
    token = TOKEN_FILE.read_text(encoding="utf-8").strip()
    if len(token) < 32:
        raise RuntimeError(
            f"Bridge token in {TOKEN_FILE} is empty or too short (minimum 32 characters). "
            "Run 'python setup.py --force' to generate a new secure token."
        )
    return token


class _BridgeState:
    def __init__(self) -> None:
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.ready = threading.Event()
        self.lock = threading.Lock()
        self.client: Any = None
        self.pending: Dict[str, asyncio.Future] = {}
        self.ws_error: Optional[str] = None
        self.connected_at: Optional[float] = None
        self.expected_token: Optional[str] = None
        self.started = False


_state = _BridgeState()


def _log(msg: str) -> None:
    sys.stderr.write(f"[brave-bridge] {msg}\n")
    sys.stderr.flush()


async def _ws_handler(websocket: Any) -> None:
    origin = (
        websocket.request.headers.get("Origin")
        if getattr(websocket, "request", None)
        else None
    )
    match = _EXT_ORIGIN_RE.fullmatch(origin) if origin else None
    if not match:
        await websocket.close(code=1008, reason="Forbidden origin")
        return
    if ALLOWED_EXTENSION_IDS and match.group(1) not in ALLOWED_EXTENSION_IDS:
        await websocket.close(code=1008, reason="Extension ID not allowed")
        return

    try:
        raw_auth = await asyncio.wait_for(websocket.recv(), timeout=5.0)
        auth_msg = json.loads(raw_auth)
        if not isinstance(auth_msg, dict):
            raise ValueError("Auth payload must be a JSON object")
    except Exception:
        await websocket.close(code=1008, reason="Auth timeout or invalid payload")
        return

    token = auth_msg.get("token")
    expected = _state.expected_token
    if (
        not expected
        or auth_msg.get("type") != "auth"
        or not isinstance(token, str)
        or not hmac.compare_digest(token, expected)
    ):
        await websocket.close(code=1008, reason="Unauthorized")
        return

    await websocket.send(json.dumps({"type": "auth_ok"}))

    with _state.lock:
        old_client = _state.client
        _state.client = websocket
        _state.connected_at = time.time()

    if old_client is not None and old_client is not websocket:
        try:
            await old_client.close(code=1000, reason="Replaced by newer connection")
        except Exception:
            pass

    _log("Browser extension authenticated and connected.")

    try:
        async for raw in websocket:
            try:
                msg = json.loads(raw)
                if not isinstance(msg, dict):
                    continue
            except Exception:
                continue

            if msg.get("type") == "pong":
                continue

            req_id = msg.get("id")
            if isinstance(req_id, str) and req_id:
                with _state.lock:
                    fut = _state.pending.pop(req_id, None)
                if fut and not fut.done():
                    fut.set_result(msg)
    except ConnectionClosed:
        pass
    finally:
        with _state.lock:
            if _state.client is websocket:
                _state.client = None
                _state.connected_at = None
                for fut in _state.pending.values():
                    if not fut.done():
                        fut.set_exception(RuntimeError("Browser extension disconnected."))
                _state.pending.clear()
        _log("Browser extension disconnected.")


async def _ws_main() -> None:
    _state.loop = asyncio.get_running_loop()
    try:
        async with serve(
            _ws_handler,
            WS_HOST,
            WS_PORT,
            max_size=MAX_WS_MESSAGE_BYTES,
            ping_interval=20,
            ping_timeout=20,
        ):
            _state.ready.set()
            _log(f"Listening on ws://{WS_HOST}:{WS_PORT}")
            await asyncio.Future()
    except OSError as exc:
        _state.ws_error = f"Failed to bind ws://{WS_HOST}:{WS_PORT}: {exc}"
        _state.ready.set()
        _log(_state.ws_error)


def _ensure_ws_thread() -> None:
    should_start = False
    with _state.lock:
        if _state.expected_token is None:
            _state.expected_token = _load_token()
        if not _state.started:
            _state.started = True
            should_start = True
    if should_start:
        t = threading.Thread(target=lambda: asyncio.run(_ws_main()), daemon=True)
        t.start()
    _state.ready.wait(timeout=5.0)


async def _send_rpc(
    req_id: str, action: str, params: Dict[str, Any], timeout: float
) -> Any:
    assert _state.loop is not None
    fut = _state.loop.create_future()

    with _state.lock:
        client = _state.client
        if client is None:
            raise RuntimeError(
                "Browser extension is not connected. Load the unpacked extension "
                "in brave://extensions (or chrome://extensions) and verify its badge shows ON."
            )
        _state.pending[req_id] = fut

    payload = json.dumps({"id": req_id, "action": action, "params": params})
    try:
        await client.send(payload)
        resp = await asyncio.wait_for(fut, timeout=timeout)
    except Exception as exc:
        if isinstance(exc, ConnectionClosed):
            with _state.lock:
                if _state.client is client:
                    _state.client = None
                    _state.connected_at = None
        raise
    finally:
        with _state.lock:
            if _state.pending.get(req_id) is fut:
                _state.pending.pop(req_id, None)
        if not fut.done():
            fut.cancel()

    if not resp.get("ok"):
        raise RuntimeError(resp.get("error") or f"Action '{action}' failed.")
    return resp.get("result")


def _rpc(
    action: str, params: Optional[Dict[str, Any]] = None, timeout: float = 20.0
) -> Any:
    _ensure_ws_thread()
    if _state.ws_error:
        raise RuntimeError(_state.ws_error)
    if _state.loop is None:
        raise RuntimeError("WebSocket loop is not running.")
    req_id = uuid.uuid4().hex
    cfut = asyncio.run_coroutine_threadsafe(
        _send_rpc(req_id, action, params or {}, timeout), _state.loop
    )
    try:
        return cfut.result(timeout=timeout + 2.0)
    except TimeoutError:
        cfut.cancel()
        raise RuntimeError(f"Action '{action}' timed out.") from None


@app.tool()
def bridge_status() -> str:
    """Check whether the browser extension is connected to the local MCP bridge."""
    _ensure_ws_thread()
    with _state.lock:
        connected = _state.client is not None
        connected_at = _state.connected_at
    return json.dumps(
        {
            "connected": connected,
            "ws_url": f"ws://{WS_HOST}:{WS_PORT}",
            "ws_error": _state.ws_error,
            "connected_at": connected_at,
            "extension_dir": str(BASE_DIR / "extension"),
            "screenshot_dir": str(SCREENSHOT_DIR),
        },
        indent=2,
    )


@app.tool()
def list_tabs() -> str:
    """List all open tabs in the connected browser."""
    tabs = _rpc("list_tabs")
    return json.dumps(tabs, indent=2)


@app.tool()
def focus_tab(tab_id: int) -> str:
    """Activate a browser tab by its numeric tab ID and focus its window."""
    res = _rpc("focus_tab", {"tab_id": tab_id})
    return json.dumps(res, indent=2)


@app.tool()
def open_tab(url: str, active: bool = True) -> str:
    """Open a new HTTP/HTTPS tab in the connected browser."""
    res = _rpc("open_tab", {"url": url, "active": active})
    return json.dumps(res, indent=2)


@app.tool()
def navigate_tab(tab_id: int, url: str) -> str:
    """Navigate an existing browser tab to an HTTP/HTTPS URL."""
    res = _rpc("navigate_tab", {"tab_id": tab_id, "url": url})
    return json.dumps(res, indent=2)


@app.tool()
def read_page(tab_id: Optional[int] = None, max_chars: int = 25000) -> str:
    """Read visible text, inputs, and buttons from a browser tab (defaults to active tab)."""
    res = _rpc("read_page", {"tab_id": tab_id, "max_chars": max_chars})
    return json.dumps(res, indent=2, ensure_ascii=False)


@app.tool()
def fill_and_submit(
    text: str,
    tab_id: Optional[int] = None,
    selector: str = 'div.ProseMirror, [contenteditable="true"], textarea',
    clear_first: bool = True,
    submit: bool = False,
    submit_selector: Optional[str] = None,
) -> str:
    """Fill a text input or contenteditable editor (such as AI chat inputs) and optionally submit."""
    res = _rpc(
        "fill_and_submit",
        {
            "tab_id": tab_id,
            "selector": selector,
            "text": text,
            "clear_first": clear_first,
            "submit": submit,
            "submit_selector": submit_selector,
        },
        timeout=25.0,
    )
    return json.dumps(res, indent=2)


@app.tool()
def click_element(
    selector: str = "button, a, [role='button']",
    text_match: Optional[str] = None,
    tab_id: Optional[int] = None,
) -> str:
    """Click a visible element matching a CSS selector (and optional case-insensitive text substring)."""
    res = _rpc(
        "click_element",
        {"tab_id": tab_id, "selector": selector, "text_match": text_match},
    )
    return json.dumps(res, indent=2)


@app.tool()
def screenshot_tab(tab_id: Optional[int] = None) -> str:
    """Capture a PNG screenshot of a browser tab and save it under screenshots/."""
    res = _rpc("screenshot_tab", {"tab_id": tab_id}, timeout=25.0)
    data_url = res.pop("dataUrl", "")
    prefix = "data:image/png;base64,"
    if not isinstance(data_url, str) or not data_url.startswith(prefix):
        raise RuntimeError("Unexpected screenshot format returned by extension.")
    encoded = data_url[len(prefix) :]
    max_png_bytes = MAX_WS_MESSAGE_BYTES
    if len(encoded) > ((max_png_bytes + 2) // 3) * 4:
        raise RuntimeError("Screenshot exceeds maximum allowed size.")
    try:
        png_bytes = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise RuntimeError("Invalid screenshot data returned by extension.") from exc
    if len(png_bytes) > max_png_bytes:
        raise RuntimeError("Screenshot exceeds maximum allowed size.")
    if not png_bytes.startswith(PNG_SIGNATURE):
        raise RuntimeError("Screenshot data is not a valid PNG image.")
    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    tab_label = res.get("tabId", "active")
    if not isinstance(tab_label, int) or tab_label < 0:
        tab_label = "active"
    out_path = (
        SCREENSHOT_DIR / f"tab_{tab_label}_{int(time.time())}_{uuid.uuid4().hex[:8]}.png"
    )
    out_path.write_bytes(png_bytes)
    res["screenshot_path"] = str(out_path)
    return json.dumps(res, indent=2)


if __name__ == "__main__":
    _ensure_ws_thread()
    app.run(transport="stdio")
