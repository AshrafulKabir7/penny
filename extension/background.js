// Penny for Chrome, background worker. Clicking the toolbar button (or Alt+Shift+P) lays Penny's overlay on the tab.
// A question from its ask bar is answered here: the visible tab is captured with Penny's drawings hidden, the pointer
// is marked on it, and the model's scene ops stream back to the overlay. Two ways to reach a model, both the user's
// own: an API key (kept in this browser's extension storage; the model is called straight from the browser), or an
// account signed in through the Penny app for Windows (ChatGPT, Claude API, Google), reached over native messaging.
// Penny has no server.

import { ClaudeApiProvider, testClaudeKey, listClaudeModels } from "../src/main/providers/anthropic.js";
import { OpenAiApiProvider, testOpenAiKey, listOpenAiModels } from "../src/main/providers/openai.js";
import { GeminiApiProvider, testGeminiKey, listGeminiModels } from "../src/main/providers/gemini.js";
import { POINTING, gestureOnShot } from "../src/main/gesture.js";
import { answerSpace, inSpace } from "../src/main/prompt.js";
import { sculpt as idolSculpt } from "../src/main/idol.js";
import { ACCOUNTS, KEY_FOR, loadSettings as settings } from "./models.js";

const MAX_WIDTH = 1600; // screenshot width sent to the model
const FOLLOW_UP_MS = 5 * 60_000;

/** Browser-only client options; `devBaseUrls` (set from DevTools, never in the UI) points a provider at a mock. */
function clientOptions(provider, s) {
  const base = s.devBaseUrls?.[provider];
  if (provider === "gemini") return base ? { httpOptions: { baseUrl: base } } : {};
  return { dangerouslyAllowBrowser: true, ...(base ? { baseURL: base } : {}) };
}

function createProvider(s, tabId) {
  const id = s.provider;
  if (ACCOUNTS[id]) return new AppProvider({ model: `${ACCOUNTS[id].prefix}:${s.models[id]}`, session: String(tabId) });
  const options = { model: s.models[id], getKey: () => s.keys[KEY_FOR[id]], clientOptions: clientOptions(id, s), log: console.log };
  const provider = id === "openai" ? new OpenAiApiProvider(options) : id === "gemini" ? new GeminiApiProvider(options) : new ClaudeApiProvider(options);
  provider.effort = s.effort;
  return provider;
}

// ---------------------------------------------------------------- tabs

const tabs = new Map(); // tabId -> { port, provider, providerKey, visuals, lastAnswerAt, askSeq, waits, openWhenReady }

function tabState(tabId) {
  if (!tabs.has(tabId)) tabs.set(tabId, { port: null, provider: null, providerKey: "", visuals: false, lastAnswerAt: 0, askSeq: 0, waits: new Map(), openWhenReady: false });
  return tabs.get(tabId);
}

const send = (t, type, data) => {
  try {
    t.port?.postMessage({ type, data });
  } catch {}
};

chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.get(tabId)?.provider?.cancel();
  tabs.delete(tabId);
});

chrome.action.onClicked.addListener(async (tab) => {
  const t = tabState(tab.id);
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
  } catch {
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#d93025" });
    chrome.action.setBadgeText({ tabId: tab.id, text: "×" });
    chrome.action.setTitle({ tabId: tab.id, title: "Penny can't draw on this page (browser pages and the Web Store are off limits)." });
    return;
  }
  if (t.port) openAskBar(tab.id, t);
  else t.openWhenReady = true; // the overlay is still loading
});

function openAskBar(tabId, t) {
  // Focus the overlay frame first; a frame can't take the keyboard focus by itself.
  chrome.scripting.executeScript({ target: { tabId }, func: () => window.__pennyOverlay?.focus() }).catch(() => {});
  send(t, "ask:open");
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "overlay" || !port.sender?.tab) return;
  const tabId = port.sender.tab.id;
  const t = tabState(tabId);
  t.port = port;
  port.onDisconnect.addListener(() => {
    if (t.port === port) t.port = null;
  });
  port.onMessage.addListener(async ({ type, data }) => {
    if (type === "ready") {
      const s = await settings();
      send(t, "settings", { muted: !s.speak, captions: s.captions, voice: "system" });
      if (t.openWhenReady) {
        t.openWhenReady = false;
        openAskBar(tabId, t);
      }
    } else if (type === "ask") ask(tabId, t, data);
    else if (type === "cancel") {
      t.askSeq++;
      t.provider?.cancel();
    } else if (type === "visuals") t.visuals = !!data;
    else if (type === "capture-ready") t.waits.get(data)?.();
    else if (type === "open-options") chrome.runtime.openOptionsPage();
    else if (type === "sculpt") {
      sculptFromTab(t, data).then(
        (bytes) => send(t, "sculpt-result", { reqId: data.reqId, bytes: toBase64(bytes) }),
        (err) => send(t, "sculpt-result", { reqId: data.reqId, error: String(err?.message || err) }),
      );
    }
  });
});

// Settings changed on the options page: the next question uses them.
chrome.storage.onChanged.addListener(async () => {
  const s = await settings();
  for (const t of tabs.values()) send(t, "settings", { muted: !s.speak, captions: s.captions, voice: "system" });
});

// ---------------------------------------------------------------- asking

async function ask(tabId, t, { question, pointer, gesture, view }) {
  question = String(question || "").trim();
  if (!question) return;
  const id = ++t.askSeq;
  t.provider?.cancel();
  send(t, "answer:start", { question });
  try {
    const s = await settings();
    if (KEY_FOR[s.provider] && !s.keys[KEY_FOR[s.provider]]) {
      chrome.runtime.openOptionsPage();
      throw Object.assign(new Error("Add your API key in Penny's settings first."), { needsKey: true });
    }
    const providerKey = JSON.stringify([s.provider, s.models[s.provider], s.keys[KEY_FOR[s.provider]], s.devBaseUrls]);
    if (t.providerKey !== providerKey) {
      t.provider?.dispose();
      t.provider = createProvider(s, tabId);
      t.providerKey = providerKey;
    }
    t.provider.effort = s.effort;
    const tab = await chrome.tabs.get(tabId);
    let shot = await capture(t, tab);
    if (id !== t.askSeq) return;
    if (t.clean) {
      b64(await t.clean.convertToBlob({ type: "image/jpeg", quality: 0.72 }))
        .then((cleanB64) => id === t.askSeq && send(t, "answer:shot", { jpeg: cleanB64.toString(), w: shot.imageWidth, h: shot.imageHeight }))
        .catch(() => {});
    }
    shot = await withPointer(shot, question, pointer, gesture, view);
    const space = answerSpace(t.provider.model, shot); // Gemini models answer on a 0-1000 grid
    send(t, "answer:space", space);
    send(t, "answer:pointer", inSpace(shot, space).pointer);
    const followUp = t.visuals || Date.now() - t.lastAnswerAt < FOLLOW_UP_MS;
    if (!followUp && t.provider.turns > 0) await t.provider.newTopic();
    await t.provider.ask({
      question,
      shot,
      visualsOnScreen: t.visuals,
      onDelta: (text) => id === t.askSeq && send(t, "answer:delta", text),
    });
    if (id !== t.askSeq) return;
    send(t, "answer:end");
    t.lastAnswerAt = Date.now();
  } catch (err) {
    if (err.cancelled || id !== t.askSeq) return;
    console.warn("[penny]", err);
    if (err.needsKey || err.needsApp) chrome.runtime.openOptionsPage();
    send(t, "answer:error", { message: friendly(err) });
  }
}

/** The provider messages name the desktop app's Accounts window; here the keys live in the options page. */
function friendly(err) {
  const m = String(err?.message || err).replace(/ in Accounts \(tray menu\)| in Accounts/g, " in Penny's settings").replace(/ \(tray menu\)/g, "");
  return m.length > 180 ? `${m.slice(0, 180)}…` : m;
}

// ---------------------------------------------------------------- the screenshot

/** Captures what the tab shows, with Penny's drawings hidden for that moment. */
async function capture(t, tab) {
  if (!tab.active) throw new Error("Switch back to this tab, then ask again.");
  await new Promise((resolve) => {
    const token = String(Math.random()).slice(2);
    const done = () => {
      t.waits.delete(token);
      resolve();
    };
    t.waits.set(token, done);
    send(t, "capture:prepare", { token });
    setTimeout(done, 500); // never hang on an overlay that went away
  });
  let url;
  try {
    url = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: 90 });
  } catch (err) {
    throw new Error(/permission|activeTab/i.test(err.message) ? "Click Penny's button (or press Alt+Shift+P) on this page again so it can see the page." : `Couldn't capture the page: ${err.message}`);
  } finally {
    send(t, "capture:done");
  }
  const bitmap = await createImageBitmap(await (await fetch(url)).blob());
  const scale = Math.min(1, MAX_WIDTH / bitmap.width);
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  // An unmarked copy: the pointer ring is drawn on `canvas` later, and Idol should see the page as it is.
  t.clean = new OffscreenCanvas(canvas.width, canvas.height);
  t.clean.getContext("2d").drawImage(canvas, 0, 0);
  let host = "";
  try {
    host = new URL(tab.url).host;
  } catch {}
  return { canvas, imageWidth: canvas.width, imageHeight: canvas.height, title: [tab.title, host].filter(Boolean).join(" · ") };
}

/**
 * Adds where the user pointed, as the desktop app does: with "this"/"here" in the question (or a traced path), the
 * pointer is ringed on the screenshot in magenta and a close-up of that spot goes along.
 */
async function withPointer(shot, question, pointer, gestureRaw, view) {
  const { canvas, ...facts } = shot;
  const encode = async (c) => b64(await c.convertToBlob({ type: "image/jpeg", quality: 0.85 }));
  const plain = async (p = null) => ({ ...facts, pointer: p, jpeg: await encode(canvas) });
  if (!view?.[0]) return plain();
  const gesture = gestureRaw?.length ? gestureOnShot({ points: gestureRaw, view }, shot) : null;
  const pt = gesture ? gesture.target : pointer ? { x: Math.round((pointer.x / view[0]) * shot.imageWidth), y: Math.round((pointer.y / view[1]) * shot.imageHeight) } : null;
  if (!pt) return plain();
  const meant = !!gesture || POINTING.test(question);
  if (!meant) return plain({ ...pt, meant });
  const ctx = canvas.getContext("2d");
  ctx.lineCap = ctx.lineJoin = "round";
  const path = (pts) => {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
  };
  if (gesture) {
    path(gesture.points);
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 9;
    ctx.stroke();
    ctx.strokeStyle = "#ec00aa";
    ctx.lineWidth = 5;
    ctx.stroke();
  }
  if (!gesture?.loop) {
    const ring = (r, width, color) => {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
    };
    ring(15.5, 9, "#fff");
    ring(15.5, 5, "#ec00aa");
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, 2.5, 0, Math.PI * 2);
    ctx.fillStyle = "#ec00aa";
    ctx.fill();
  }
  // A 2x close-up of the spot (or of the circled area).
  const span = gesture?.loop ? [gesture.box[2] - gesture.box[0], gesture.box[3] - gesture.box[1]] : [0, 0];
  const cw = Math.min(canvas.width, Math.max(440, Math.round(span[0] * 1.4)));
  const ch = Math.min(canvas.height, Math.max(260, Math.round(span[1] * 1.4)));
  const cx = Math.max(0, Math.min(canvas.width - cw, Math.round(pt.x - cw / 2)));
  const cy = Math.max(0, Math.min(canvas.height - ch, Math.round(pt.y - ch / 2)));
  const zoom = Math.min(2, 1400 / cw);
  const close = new OffscreenCanvas(Math.round(cw * zoom), Math.round(ch * zoom));
  const cctx = close.getContext("2d");
  cctx.imageSmoothingQuality = "high";
  cctx.drawImage(canvas, cx, cy, cw, ch, 0, 0, close.width, close.height);
  return {
    ...facts,
    jpeg: await encode(canvas),
    closeup: await encode(close),
    closeupBox: [cx, cy, cx + cw, cy + ch],
    pointer: { ...pt, meant, ...(gesture?.loop ? { box: gesture.box } : {}) },
    gesture: gesture ? { loop: gesture.loop, box: gesture.box } : null,
  };
}

/** The providers read images as `jpeg.toString("base64")` (Node buffers on the desktop); this stands in for one. */
async function b64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const text = btoa(s);
  return { toString: () => text };
}

// ---------------------------------------------------------------- the Penny app (accounts signed in on this PC)

const HOST = "app.penny.host";
const NO_APP = "Signing in needs the Penny app for Windows. Install it, open it once, then try again.";
let app = null; // { port, handlers } while the app's host is connected
let appSeq = 0;

function appPort() {
  if (app) return app;
  const a = { port: chrome.runtime.connectNative(HOST), handlers: new Map() };
  a.port.onMessage.addListener((msg) => a.handlers.get(msg.id)?.(msg));
  a.port.onDisconnect.addListener(() => {
    const why = chrome.runtime.lastError?.message || "";
    const missing = /not found|forbidden/i.test(why);
    for (const fn of a.handlers.values()) fn({ type: "error", missing, message: missing ? NO_APP : `The Penny app stopped answering${why ? ` (${why})` : ""}. Ask again.` });
    if (app === a) app = null;
  });
  app = a;
  return a;
}

/** One request to the app, resolved with its reply. */
function appCall(msg) {
  return new Promise((resolve) => {
    const a = appPort();
    const id = ++appSeq;
    a.handlers.set(id, (reply) => {
      a.handlers.delete(id);
      resolve(reply);
    });
    a.port.postMessage({ ...msg, id });
  });
}

/** A model reached through the Penny app with an account signed in there; same interface as the API providers. */
class AppProvider {
  constructor({ model, session }) {
    this.model = model;
    this.session = session;
    this.effort = "off";
    this.turnCount = 0;
  }

  get turns() {
    return this.turnCount;
  }

  ask({ question, shot, visualsOnScreen, onDelta }) {
    return new Promise((resolve, reject) => {
      const a = appPort();
      const id = ++appSeq;
      let text = "";
      a.handlers.set(id, (msg) => {
        if (msg.type === "delta") {
          text += msg.text;
          return onDelta(msg.text);
        }
        a.handlers.delete(id);
        if (msg.type === "end") {
          this.turnCount++;
          resolve({ text });
        } else reject(Object.assign(new Error(msg.message), { cancelled: !!msg.cancelled, needsApp: !!msg.missing }));
      });
      const images = { jpeg: shot.jpeg.toString(), closeup: shot.closeup ? shot.closeup.toString() : null };
      a.port.postMessage({ id, type: "ask", session: this.session, model: this.model, effort: this.effort, question, visualsOnScreen, shot: { ...shot, ...images } });
    });
  }

  cancel() {
    app?.port.postMessage({ type: "cancel", session: this.session });
  }

  newTopic() {
    this.turnCount = 0;
    app?.port.postMessage({ type: "new-topic", session: this.session });
  }

  dispose() {
    this.cancel();
  }
}

// ---------------------------------------------------------------- 3D from pictures (Idol)

const sculpted = new Map(); // picture hash -> .ply bytes, the last few, so asking again spends no GPU time

/** A real 3D copy of the object in part of the tab's last screenshot (box in fractions of the view), as .ply bytes. */
async function sculptFromTab(t, { box, photo }) {
  if (!t.clean) throw new Error("No screenshot to sculpt from yet.");
  const W = t.clean.width;
  const H = t.clean.height;
  const [bx0, by0, bx1, by1] = (box || []).map(Number);
  const mx = (bx1 - bx0) * 0.06; // a little room around the object; Idol cuts the background out itself
  const my = (by1 - by0) * 0.06;
  const x = Math.max(0, Math.floor((bx0 - mx) * W));
  const y = Math.max(0, Math.floor((by0 - my) * H));
  const w = Math.min(W - x, Math.ceil((bx1 - bx0 + 2 * mx) * W));
  const h = Math.min(H - y, Math.ceil((by1 - by0 + 2 * my) * H));
  if (!(w >= 24 && h >= 24)) throw new Error("That part of the page is too small to sculpt.");
  const crop = new OffscreenCanvas(w, h);
  crop.getContext("2d").drawImage(t.clean, x, y, w, h, 0, 0, w, h);
  const png = await crop.convertToBlob({ type: "image/png" });
  const digest = await crypto.subtle.digest("SHA-256", await png.arrayBuffer());
  const key = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("") + (photo ? ":photo" : ":render");
  if (sculpted.has(key)) return sculpted.get(key);
  const s = await settings();
  // A sculpt can outlast the 30 s a quiet extension worker is allowed; any extension call resets that clock.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
  try {
    const bytes = await idolSculpt({ image: png, photo: !!photo, token: s.keys.huggingface, space: s.idolSpace });
    sculpted.set(key, bytes);
    if (sculpted.size > 4) sculpted.delete(sculpted.keys().next().value);
    return bytes;
  } finally {
    clearInterval(keepAlive);
  }
}

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------------------------------------------------------------- options page

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg?.type === "accounts") {
    appCall({ type: "status" }).then((r) => reply(r.type === "error" ? { installed: false, missing: r.missing, message: r.message } : { installed: true, ...r }));
    return true;
  }
  if (msg?.type === "login") {
    appCall({ type: "login", account: msg.account }).then((r) => reply(r.type === "error" ? { error: r.message } : r));
    return true;
  }
  if (msg?.type === "list-models") {
    (async () => {
      const s = await settings();
      const p = msg.provider || s.provider;
      if (ACCOUNTS[p]) {
        const r = await appCall({ type: "models" });
        if (r.type === "error") return reply({ models: [] });
        const key = { chatgpt: "codex", "claude-account": "claude", "google-account": "agy" }[p];
        return reply({ models: r[key] || [] });
      }
      const key = s.keys[KEY_FOR[p]];
      if (!key) return reply({ models: [] });
      const listFn = { claude: listClaudeModels, openai: listOpenAiModels, gemini: listGeminiModels }[p];
      const models = listFn ? await listFn(key, clientOptions(p, s)) : [];
      return reply({ models });
    })().catch(() => reply({ models: [] }));
    return true;
  }
  if (msg?.type !== "test") return;
  // A Hugging Face token is only asked whose it is; no GPU time is spent.
  const whoami = async (key) => {
    const res = await fetch("https://huggingface.co/api/whoami-v2", { headers: { authorization: `Bearer ${key}` } });
    if (!res.ok) throw Object.assign(new Error("Hugging Face didn't accept this token."), { status: res.status });
    return (await res.json()).name;
  };
  const test = { claude: testClaudeKey, openai: testOpenAiKey, gemini: testGeminiKey, huggingface: whoami }[msg.provider];
  settings()
    .then((s) => test(msg.key, msg.model, clientOptions(msg.provider, s)))
    .then(
      (text) => reply({ ok: true, text }),
      (err) => reply({ ok: false, message: String(err?.status ? `${err.status}: ${err.message}` : err?.message || err).slice(0, 300) }),
    );
  return true; // replies asynchronously
});

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.runtime.openOptionsPage();
});
