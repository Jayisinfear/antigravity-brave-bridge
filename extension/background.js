try {
  importScripts("config.js");
} catch (_) {
  // Handled by validateBridgeConfig(), which shows the CFG badge until setup.py is run.
}

let ws = null;
let reconnectTimer = null;
let isAuthenticated = false;
let inFlightActions = 0;
const MAX_IN_FLIGHT_ACTIONS = 8;
const PLACEHOLDER_TOKEN = "REPLACE_WITH_TOKEN_FROM_SETUP_PY";

function setBadge(text, color) {
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {
    // Ignore badge errors during worker startup/teardown.
  }
}

function scheduleReconnect(delayMs = 3000) {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delayMs);
}

function sendJson(socket, payload) {
  if (socket && ws === socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function validateBridgeConfig() {
  if (typeof BRIDGE_CONFIG === "undefined" || !isPlainObject(BRIDGE_CONFIG)) {
    throw new Error("Missing BRIDGE_CONFIG. Run 'python setup.py' to generate extension/config.js.");
  }

  const expectedPort = String(BRIDGE_CONFIG.expectedPort ?? "9333");
  if (!/^\d{1,5}$/.test(expectedPort)) {
    throw new Error("Invalid expectedPort in BRIDGE_CONFIG.");
  }
  const portNum = Number(expectedPort);
  if (portNum < 1 || portNum > 65535) {
    throw new Error("expectedPort must be between 1 and 65535.");
  }

  if (
    typeof BRIDGE_CONFIG.token !== "string" ||
    BRIDGE_CONFIG.token.length < 32 ||
    BRIDGE_CONFIG.token === PLACEHOLDER_TOKEN
  ) {
    throw new Error("Invalid or placeholder token. Run 'python setup.py'.");
  }

  const validatedUrl = assertLoopbackWsUrl(BRIDGE_CONFIG.wsUrl, expectedPort);
  return { wsUrl: validatedUrl, token: BRIDGE_CONFIG.token };
}

function assertLoopbackWsUrl(rawUrl, expectedPort) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid WebSocket URL.");
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new Error("Blocked non-loopback WebSocket host.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("WebSocket URL must not contain credentials, query, or fragment.");
  }
  if (parsed.pathname !== "/") {
    throw new Error("WebSocket URL must use root path '/'.");
  }
  const effectivePort = parsed.port || (parsed.protocol === "wss:" ? "443" : "80");
  if (effectivePort !== expectedPort) {
    throw new Error("Blocked unexpected WebSocket port.");
  }
  return parsed.toString();
}

function assertHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid HTTP(S) URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked non-HTTP(S) URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

async function resolveTab(tabId) {
  if (tabId !== undefined && tabId !== null) {
    if (!Number.isInteger(tabId) || tabId < 0) {
      throw new Error("tab_id must be a non-negative integer.");
    }
    return await chrome.tabs.get(tabId);
  }
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!activeTab) {
    throw new Error("No active tab found.");
  }
  return activeTab;
}

async function focusTabWindow(tab) {
  if (typeof tab.windowId !== "number") {
    throw new Error(`Tab ${tab.id} has no associated browser window.`);
  }
  const win = await chrome.windows.get(tab.windowId);
  if (win.type !== "normal") {
    throw new Error(`Cannot focus non-normal window type: ${win.type}`);
  }
  await chrome.windows.update(tab.windowId, { focused: true });
  return await chrome.tabs.update(tab.id, { active: true });
}

async function handleAction(action, params = {}) {
  switch (action) {
    case "list_tabs": {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        index: t.index,
        active: Boolean(t.active),
        title: t.title || "",
        url: t.url || ""
      }));
    }

    case "focus_tab": {
      const tab = await resolveTab(params.tab_id);
      const updated = await focusTabWindow(tab);
      return {
        id: updated.id,
        windowId: updated.windowId,
        title: updated.title || "",
        url: updated.url || ""
      };
    }

    case "open_tab": {
      if (typeof params.url !== "string" || !params.url) {
        throw new Error("url must be a non-empty string.");
      }
      if (params.active !== undefined && typeof params.active !== "boolean") {
        throw new Error("active must be a boolean.");
      }
      const url = assertHttpUrl(params.url);
      const created = await chrome.tabs.create({
        url,
        active: params.active !== false
      });
      return { id: created.id, windowId: created.windowId, url: created.url || url };
    }

    case "navigate_tab": {
      if (typeof params.url !== "string" || !params.url) {
        throw new Error("url must be a non-empty string.");
      }
      const url = assertHttpUrl(params.url);
      const tab = await resolveTab(params.tab_id);
      const updated = await chrome.tabs.update(tab.id, { url });
      return { id: updated.id, windowId: updated.windowId, url: updated.url || url };
    }

    case "read_page": {
      const tab = await resolveTab(params.tab_id);
      if (
        params.max_chars !== undefined &&
        (!Number.isInteger(params.max_chars) || params.max_chars < 0 || params.max_chars > 100000)
      ) {
        throw new Error("max_chars must be an integer from 0 to 100000.");
      }
      const maxChars = params.max_chars ?? 25000;
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (limit) => {
          const text = (document.body?.innerText || "").trim();
          const trimmed = limit === 0 ? "" : (text.length > limit ? text.slice(text.length - limit) : text);

          const describeEl = (el, idx) => ({
            idx,
            tag: el.tagName.toLowerCase(),
            id: el.id || "",
            role: el.getAttribute("role") || "",
            ariaLabel: el.getAttribute("aria-label") || "",
            placeholder: el.getAttribute("placeholder") || "",
            contentEditable: el.isContentEditable,
            disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
            text: (el.innerText || el.value || "").trim().slice(0, 120)
          });

          const inputs = Array.from(
            document.querySelectorAll('textarea, input:not([type="hidden"]), [contenteditable="true"]')
          )
            .filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)
            .slice(0, 20)
            .map(describeEl);

          const buttons = Array.from(
            document.querySelectorAll('button, [role="button"]')
          )
            .filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)
            .slice(0, 40)
            .map(describeEl);

          return {
            title: document.title,
            url: location.href,
            textLength: text.length,
            truncated: text.length > limit,
            text: trimmed,
            inputs,
            buttons
          };
        },
        args: [maxChars]
      });
      if (!results?.length || !results[0]) {
        throw new Error("Could not read the selected tab.");
      }
      if (results[0].result === undefined) {
        throw new Error("Tab read returned no content.");
      }
      return results[0].result;
    }

    case "fill_and_submit": {
      const tab = await resolveTab(params.tab_id);
      if (params.selector !== undefined && (typeof params.selector !== "string" || !params.selector)) {
        throw new Error("selector must be a non-empty string.");
      }
      if (typeof params.text !== "string") {
        throw new Error("text must be a string.");
      }
      if (params.clear_first !== undefined && typeof params.clear_first !== "boolean") {
        throw new Error("clear_first must be a boolean.");
      }
      if (params.submit !== undefined && typeof params.submit !== "boolean") {
        throw new Error("submit must be a boolean.");
      }
      if (
        params.submit_selector !== undefined &&
        params.submit_selector !== null &&
        typeof params.submit_selector !== "string"
      ) {
        throw new Error("submit_selector must be a string.");
      }
      const selector = params.selector ?? 'div.ProseMirror, [contenteditable="true"], textarea';
      const text = params.text;
      const clearFirst = params.clear_first !== false;
      const submit = Boolean(params.submit);
      const submitSelector = params.submit_selector || null;

      await focusTabWindow(tab);

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async (sel, value, shouldClear, shouldSubmit, sendSel) => {
          const isVisible = (el) => Boolean(el && (el.offsetParent !== null || el.getClientRects().length > 0));
          const isEnabled = (el) => Boolean(
            el &&
            !el.disabled &&
            !el.readOnly &&
            el.getAttribute("aria-disabled") !== "true" &&
            el.getAttribute("aria-readonly") !== "true"
          );
          const findVisibleEnabled = (q) => {
            const matches = Array.from(document.querySelectorAll(q));
            return matches.find((el) => isVisible(el) && isEnabled(el)) || null;
          };

          const target = findVisibleEnabled(sel);
          if (!target) {
            throw new Error(`No visible, enabled input element found for selector: ${sel}`);
          }

          target.focus();

          if (target.isContentEditable) {
            if (shouldClear) {
              document.execCommand("selectAll", false, null);
              document.execCommand("delete", false, null);
            }
            const inserted = document.execCommand("insertText", false, value);
            if (!inserted) {
              target.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, data: value, inputType: "insertText" }));
              target.textContent = shouldClear ? value : `${target.textContent || ""}${value}`;
              target.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
            }
            const observed = (target.innerText || target.textContent || "").trim();
            if (value.trim() && !observed.includes(value.trim().slice(0, 32))) {
              throw new Error("Controlled contenteditable field did not retain inserted text.");
            }
          } else {
            const proto = target.tagName === "TEXTAREA"
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;
            const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
            const nextVal = shouldClear ? value : `${target.value || ""}${value}`;
            if (descriptor && descriptor.set) {
              descriptor.set.call(target, nextVal);
            } else {
              target.value = nextVal;
            }
            target.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
            target.dispatchEvent(new Event("change", { bubbles: true }));
            if (value && target.value !== nextVal) {
              throw new Error("Controlled input field did not retain assigned value.");
            }
          }

          let submittedBy = null;
          if (shouldSubmit) {
            await new Promise((r) => setTimeout(r, 250));
            if (sendSel) {
              const btn = findVisibleEnabled(sendSel);
              if (!btn) {
                throw new Error(`Visible, enabled submit button not found: ${sendSel}`);
              }
              btn.click();
              submittedBy = `button:${sendSel}`;
            } else {
              const autoBtn = findVisibleEnabled(
                'button[aria-label*="Send" i], button[data-testid*="send" i]'
              );
              if (autoBtn) {
                autoBtn.click();
                submittedBy = "auto_send_button";
              } else {
                target.dispatchEvent(
                  new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
                );
                target.dispatchEvent(
                  new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
                );
                submittedBy = "enter_key";
              }
            }
          }

          return {
            filledTag: target.tagName.toLowerCase(),
            contentEditable: target.isContentEditable,
            lengthSet: value.length,
            submittedBy
          };
        },
        args: [selector, text, clearFirst, submit, submitSelector]
      });
      if (!results?.length || !results[0]) {
        throw new Error("Could not execute fill_and_submit on the selected tab.");
      }
      if (results[0].result === undefined) {
        throw new Error("fill_and_submit returned no result.");
      }
      return results[0].result;
    }

    case "click_element": {
      const tab = await resolveTab(params.tab_id);
      if (params.selector !== undefined && (typeof params.selector !== "string" || !params.selector)) {
        throw new Error("selector must be a non-empty string.");
      }
      if (
        params.text_match !== undefined &&
        params.text_match !== null &&
        typeof params.text_match !== "string"
      ) {
        throw new Error("text_match must be a string.");
      }
      const selector = params.selector ?? "button, a, [role='button']";
      const textMatch = params.text_match ? params.text_match.toLowerCase() : null;

      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (sel, match) => {
          const candidates = Array.from(document.querySelectorAll(sel)).filter(
            (el) =>
              (el.offsetParent !== null || el.getClientRects().length > 0) &&
              !el.disabled &&
              el.getAttribute("aria-disabled") !== "true"
          );
          const el = match
            ? candidates.find((c) => {
                const label = `${c.innerText || ""} ${c.getAttribute("aria-label") || ""}`.toLowerCase();
                return label.includes(match);
              })
            : candidates[0];
          if (!el) {
            throw new Error(`No visible, enabled element matched selector="${sel}" text_match="${match || ""}"`);
          }
          el.scrollIntoView({ block: "center", inline: "center" });
          el.click();
          return {
            clickedTag: el.tagName.toLowerCase(),
            text: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 120)
          };
        },
        args: [selector, textMatch]
      });
      if (!results?.length || !results[0]) {
        throw new Error("Could not execute click_element on the selected tab.");
      }
      if (results[0].result === undefined) {
        throw new Error("click_element returned no result.");
      }
      return results[0].result;
    }

    case "screenshot_tab": {
      const tab = await resolveTab(params.tab_id);
      await focusTabWindow(tab);
      await new Promise((r) => setTimeout(r, 150));
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      return {
        tabId: tab.id,
        title: tab.title || "",
        url: tab.url || "",
        dataUrl
      };
    }

    default:
      throw new Error(`Unknown action: ${action}`);
  }
}

function connect() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) {
    return;
  }

  let cfg;
  try {
    cfg = validateBridgeConfig();
  } catch (err) {
    setBadge("CFG", "#DC2626");
    return;
  }

  setBadge("...", "#D97706");
  let socket;
  try {
    socket = new WebSocket(cfg.wsUrl);
  } catch (err) {
    setBadge("OFF", "#DC2626");
    scheduleReconnect(3000);
    return;
  }
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    isAuthenticated = false;
    sendJson(socket, { type: "auth", token: cfg.token });
  };

  socket.onmessage = async (event) => {
    if (ws !== socket) return;

    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!isPlainObject(msg)) {
      return;
    }

    if (msg.type === "auth_ok") {
      isAuthenticated = true;
      setBadge("ON", "#16A34A");
      return;
    }

    if (msg.type === "ping") {
      sendJson(socket, { type: "pong" });
      return;
    }

    if (typeof msg.id === "string" && msg.id && typeof msg.action === "string" && msg.action) {
      if (!isAuthenticated) {
        sendJson(socket, { id: msg.id, ok: false, error: "Not authenticated" });
        return;
      }
      const params = msg.params === undefined ? {} : msg.params;
      if (!isPlainObject(params)) {
        sendJson(socket, { id: msg.id, ok: false, error: "Invalid params object" });
        return;
      }
      if (inFlightActions >= MAX_IN_FLIGHT_ACTIONS) {
        sendJson(socket, { id: msg.id, ok: false, error: "Too many concurrent bridge actions" });
        return;
      }

      inFlightActions += 1;
      try {
        const result = await handleAction(msg.action, params);
        sendJson(socket, { id: msg.id, ok: true, result });
      } catch (err) {
        sendJson(socket, { id: msg.id, ok: false, error: err?.message || String(err) });
      } finally {
        inFlightActions = Math.max(0, inFlightActions - 1);
      }
    }
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    isAuthenticated = false;
    ws = null;
    setBadge("OFF", "#DC2626");
    scheduleReconnect(3000);
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    isAuthenticated = false;
    setBadge("ERR", "#DC2626");
    try {
      socket.close();
    } catch (_) {}
    ws = null;
    scheduleReconnect(3000);
  };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("brave-bridge-keepalive", { periodInMinutes: 0.4 });
  connect();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("brave-bridge-keepalive", { periodInMinutes: 0.4 });
  connect();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "brave-bridge-keepalive") {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connect();
    } else {
      sendJson(ws, { type: "pong" });
    }
  }
});

chrome.action.onClicked.addListener(() => {
  if (ws) {
    try {
      ws.close();
    } catch (_) {}
    ws = null;
  }
  connect();
});

chrome.alarms.create("brave-bridge-keepalive", { periodInMinutes: 0.4 });
connect();
