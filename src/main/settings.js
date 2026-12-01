// Settings kept in the user's app-data folder.

const { app } = require("electron");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { DEFAULT_MODEL } = require("./providers");

const DEFAULTS = {
  model: DEFAULT_MODEL,
  effort: "off",
  talkHotkey: "Control+Alt+Space",
  typeHotkey: "Control+Alt+T",
  clearHotkey: "Escape",
  voice: "neural", // neural | system | muted
  voiceName: "en-US-AndrewMultilingualNeural",
  language: "en",
  captions: true,
  wakeWord: false,
  hideFromCapture: false,
  whisperModel: "base",
  python: "",
  claudeModel: "claude-sonnet-5-5", // last model picked for Claude API / Claude account
  openaiModel: "gpt-6.1-terra", // the model used with the user's own OpenAI key (Accounts)
  codexModel: "default", // the model used with the user's ChatGPT account via Codex
  geminiModel: "gemini-3.8-flash", // the model used with the user's own Gemini key (Accounts)
  googleModel: "gemini-4-neon-low", // the model used with the user's Google account via Antigravity
  idolSpace: "", // the Hugging Face Space that sculpts 3D from pictures; empty = speridlabs/idol
  devServer: false,
  devPort: 8791,
};

let cache = null;

function file() {
  return join(app.getPath("userData"), "settings.json");
}

function load() {
  if (cache) return cache;
  let saved = {};
  try {
    if (existsSync(file())) saved = JSON.parse(readFileSync(file(), "utf8"));
  } catch {}
  cache = { ...DEFAULTS, ...saved };
  return cache;
}

function update(patch) {
  cache = { ...load(), ...patch };
  try {
    writeFileSync(file(), JSON.stringify(cache, null, 2));
  } catch {}
  return cache;
}

module.exports = { load, update, DEFAULTS };
