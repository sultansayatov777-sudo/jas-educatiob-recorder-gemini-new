'use strict';
// Настройки программы. Ключи API хранятся зашифрованными средствами ОС (safeStorage).
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { DEFAULT_CHECKLIST } = require('./checklist');

const SECRET_KEYS = ['openaiKey', 'anthropicKey', 'geminiKey'];

function defaults() {
  return {
    managerName: '',
    outputDir: path.join(app.getPath('documents'), 'JAS Lessons'),
    transcribeModel: 'gemini-3.8-flash',
    transcribePrompt:
      'Вводный урок в образовательном центре JAS Education, подготовка к ЕНТ (ҰБТ). ' +
      'Разговор на русском и казахском языках. Сәлеметсіз бе. Грант, балл, пробный ЕНТ, университет, факультет, профильные предметы.',
    analysisProvider: 'gemini',
    analysisModel: 'gemini-3.8-flash',
    segmentSeconds: 60,
    checklist: DEFAULT_CHECKLIST,
  };
}

let cache = null;
const file = () => path.join(app.getPath('userData'), 'settings.json');

function load() {
  if (cache) return cache;
  const base = defaults();
  try {
    cache = { ...base, ...JSON.parse(fs.readFileSync(file(), 'utf8')) };
  } catch {
    cache = { ...base };
  }
  if (!cache.checklist || !cache.checklist.trim()) cache.checklist = DEFAULT_CHECKLIST;
  return cache;
}

function save() {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(cache, null, 2));
}

function get() {
  const { secrets, ...pub } = load();
  return pub;
}

function getSecret(key) {
  const s = load().secrets && load().secrets[key];
  if (!s) return '';
  try {
    return s.enc ? safeStorage.decryptString(Buffer.from(s.v, 'base64')) : s.v;
  } catch {
    return '';
  }
}

function setSecret(key, value) {
  load();
  cache.secrets = cache.secrets || {};
  if (safeStorage.isEncryptionAvailable()) {
    cache.secrets[key] = { enc: true, v: safeStorage.encryptString(value).toString('base64') };
  } else {
    cache.secrets[key] = { enc: false, v: value };
  }
}

function publicView() {
  return {
    ...get(),
    hasOpenaiKey: !!getSecret('openaiKey'),
    hasAnthropicKey: !!getSecret('anthropicKey'),
    hasGeminiKey: !!getSecret('geminiKey'),
    defaultChecklist: DEFAULT_CHECKLIST,
  };
}

function set(partial) {
  load();
  const known = Object.keys(defaults());
  for (const [k, v] of Object.entries(partial || {})) {
    if (SECRET_KEYS.includes(k)) {
      if (typeof v === 'string' && v.trim()) setSecret(k, v.trim());
    } else if (known.includes(k)) {
      cache[k] = k === 'segmentSeconds' ? Math.min(300, Math.max(20, Number(v) || 60)) : v;
    }
  }
  save();
  return publicView();
}

module.exports = { get, set, getSecret, publicView };
