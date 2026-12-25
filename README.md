# Antigravity Brave Bridge

Connect your existing, logged-in **Brave** (or **Chrome / Edge / Chromium**) browser tabs to any local **MCP** (Model Context Protocol) client over an authenticated loopback WebSocket (`127.0.0.1:9333` by default).

Unlike headless/separate-profile browser automation tools, this bridge operates directly on the tabs you already have open—keeping your logins, sessions, and cookies inside your browser. Each user runs their own local copy on their own machine.

```text
MCP Client (Antigravity / Claude Desktop / Cursor)
        │  stdio (MCP)
        ▼
    server.py  (Python)
        │  ws://127.0.0.1:9333  (token-authenticated)
        ▼
  MV3 Extension  (Brave / Chrome / Edge)
        │  chrome.tabs / chrome.scripting
        ▼
  Your open browser tabs
```

## Features (9 MCP Tools)

| Tool | Parameters | Description |
| --- | --- | --- |
| `bridge_status` | *(none)* | Check connection status, WebSocket URL, extension directory, and screenshot directory. |
| `list_tabs` | *(none)* | List all open tabs (`id`, `windowId`, `index`, `active`, `title`, `url`). |
| `focus_tab` | `tab_id` | Activate a tab and bring its browser window to the foreground. |
| `open_tab` | `url`, `active=true` | Open a new `http://` or `https://` tab. |
| `navigate_tab` | `tab_id`, `url` | Navigate an existing tab to an `http://` or `https://` URL. |
| `read_page` | `tab_id?`, `max_chars=25000` | Read visible page text plus up to 20 visible inputs and 40 visible buttons. Defaults to the active tab (`max_chars`: 0–100000). |
| `fill_and_submit` | `text`, `tab_id?`, `selector?`, `clear_first=true`, `submit=false`, `submit_selector?` | Fill an input, textarea, or `contenteditable` editor (such as AI chat boxes) and optionally click Send or press Enter. |
| `click_element` | `selector?`, `text_match?`, `tab_id?` | Scroll to and click the first visible, enabled element matching a CSS selector and optional case-insensitive text/aria-label substring. |
| `screenshot_tab` | `tab_id?` | Capture a PNG screenshot of a tab and save it under `screenshots/`. |

## Compatibility

- **OS:** Windows, macOS, and Linux
- **Browsers:** Any Chromium browser supporting Manifest V3 unpacked extensions (Brave, Chrome, Edge, Vivaldi, Arc, etc.)
- **Python:** 3.10+ (tested on Python 3.12 with `mcp>=2.3.0,<3.0` and `websockets>=14.0,<17.0`)
- **MCP Clients:** Antigravity, Claude Desktop, Cursor, or any client supporting stdio MCP servers

## Quick Start

### 1. Clone and install dependencies

```bash
git clone https://github.com/Jayisinfear/antigravity-brave-bridge.git
cd antigravity-brave-bridge
python -m pip install -r requirements.txt
```

*(Using a virtual environment is recommended; pass that venv's Python executable path in your MCP config.)*

### 2. Generate your local token and extension config

```bash
python setup.py
```

This creates two **gitignored** local files containing a unique 256-bit random token:
- `bridge_token.txt` (read by `server.py`)
- `extension/config.js` (read by `extension/background.js`)

It also prints a ready-to-paste `mcp_config.json` snippet with your exact Python path and `server.py` path.

### 3. Load the unpacked extension in Brave (or Chrome/Edge)

1. Open `brave://extensions` (or `chrome://extensions` / `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder inside this repository.
4. Keep the extension enabled. It auto-connects and reconnects every few seconds whenever the MCP server is running.

### 4. Configure your MCP client

Add the snippet printed by `setup.py` to your MCP client configuration (for example, `mcp_config.json`):

```json
{
  "mcpServers": {
    "brave-bridge": {
      "command": "/path/to/python",
      "args": [
        "/path/to/antigravity-brave-bridge/server.py"
      ]
    }
  }
}
```

Restart or reload your MCP client. Once connected, the extension toolbar badge turns green (**`ON`**).

## Toolbar Badge Reference

| Badge | Meaning |
| --- | --- |
| **`ON`** (green) | Authenticated and connected to `server.py`. |
| **`...`** (amber) | Connecting to the local WebSocket server. |
| **`OFF`** (red) | Disconnected (server not running or connection closed). |
| **`ERR`** (red) | WebSocket error (retries automatically every 3 seconds). |
| **`CFG`** (red) | Missing or invalid `extension/config.js` (re-run `python setup.py` and reload the extension). |

Click the extension toolbar icon at any time to force an immediate reconnect.

## Advanced Options

### Custom Port

To use a port other than `9333`, regenerate the config with `--port`:

```bash
python setup.py --force --port 9444
```

Then:
1. Click **Reload** on the extension card in `brave://extensions`.
2. Add `"env": { "BRAVE_BRIDGE_PORT": "9444" }` to your `brave-bridge` MCP server config entry (the output of `setup.py` prints the exact JSON).

### Pinning Allowed Extension ID(s)

By default, `server.py` accepts connections from any `chrome-extension://<id>` origin that presents the valid secret token. To restrict connections to only your loaded extension ID, copy the 32-character ID from `brave://extensions` and set:

```json
"env": {
  "BRAVE_BRIDGE_EXTENSION_ID": "your32characterextensionidabcdef"
}
```

Multiple IDs can be comma-separated.

### Rotating Your Token

```bash
python setup.py --force
```

Then click **Reload** on the extension card and restart your MCP server.

## Security Model & Warnings

- **Broad permissions:** The extension requests `tabs`, `scripting`, `alarms`, `activeTab`, and host permissions for `http://*/*` and `https://*/*`. Any MCP client connected to `server.py` can read and interact with your open, logged-in tabs (email, dashboards, cloud consoles, etc.).
- **Localhost + token auth:** `server.py` binds strictly to `127.0.0.1` and requires a matching secret token via constant-time comparison (`hmac.compare_digest`). The extension refuses non-loopback WebSocket URLs and mismatches against its configured port.
- **Keep secrets local:** Never commit `bridge_token.txt`, `extension/config.js`, or `screenshots/` (all are listed in `.gitignore`). Each user must run `python setup.py` to generate their own token.
- **Trusted clients only:** Only connect trusted local MCP clients. Be cautious when reading untrusted web pages—page content can contain prompt-injection text aimed at your AI assistant.
- **Distribution:** Because this extension uses broad host permissions to bridge arbitrary open tabs to a local server, it is intended to be installed via **Load unpacked** rather than published on the Chrome Web Store.

## Troubleshooting

- **`Missing bridge token file`:** Run `python setup.py` from the repository root, then restart the MCP server and reload the extension.
- **Badge stays `OFF` or `ERR`:** Make sure your MCP client has started `server.py` (call `bridge_status` once—the WebSocket server starts on demand / at launch) and that nothing else is occupying port `9333`.
- **Badge shows `CFG`:** `extension/config.js` is missing, still has the placeholder token, or has an invalid `wsUrl`/`expectedPort`. Re-run `python setup.py --force` and reload the extension.
- **Cannot read internal browser pages:** Pages like `brave://`, `chrome://`, `about:`, or extension store pages block script injection by browser security design.
- **`fill_and_submit` says no element found:** Call `read_page` first to inspect the returned `inputs` and `buttons` arrays, then pass an exact CSS `selector` (and `submit_selector` if needed).

## Repository Layout

```text
antigravity-brave-bridge/
├── extension/
│   ├── background.js      # MV3 service worker (WebSocket client + tab actions)
│   ├── config.example.js  # Safe config template (no real token)
│   └── manifest.json      # Manifest V3 definition
├── .gitignore             # Excludes tokens, config.js, screenshots, cache
├── LICENSE                # MIT License
├── README.md              # Documentation
├── requirements.txt       # Python dependencies
├── server.py              # Local stdio MCP server + WebSocket bridge
└── setup.py               # Token & config.js generator
```

## Uninstalling

1. Remove the `brave-bridge` entry from your MCP client configuration.
2. Open `brave://extensions` and click **Remove** on **Antigravity Brave Bridge**.
3. Delete the cloned folder (including `bridge_token.txt`, `extension/config.js`, and `screenshots/`).

## License

MIT License — see [LICENSE](LICENSE).
