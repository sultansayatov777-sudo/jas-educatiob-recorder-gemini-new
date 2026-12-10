'use strict';
// Расшифровка одного аудиофрагмента через OpenAI Audio API.
// Язык не задаётся: модель сама определяет русский или казахский.
const fs = require('fs');
const path = require('path');

// Типичные «галлюцинации» Whisper на тишине и шуме.
const JUNK = /субтитр|продолжение следует|спасибо за просмотр|подписывайтесь на канал|dimatorzok|amara\.org/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function transcribeSegment({ filePath, apiKey, model, prompt }) {
  if (model.startsWith('gemini')) return transcribeGemini({ filePath, apiKey, model, prompt });
  if (!apiKey) throw new Error('не указан ключ OpenAI');
  const buf = await fs.promises.readFile(filePath);
  const verbose = model === 'whisper-1';

  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(2000 * 2 ** (attempt - 1));
    const form = new FormData();
    form.append('file', new Blob([buf], { type: 'audio/webm' }), path.basename(filePath));
    form.append('model', model);
    form.append('response_format', verbose ? 'verbose_json' : 'json');
    if (verbose) form.append('timestamp_granularities[]', 'segment');
    if (prompt) form.append('prompt', prompt);

    let res;
    try {
      res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      });
    } catch (e) {
      lastErr = new Error(`нет связи с OpenAI (${e.message})`);
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      lastErr = new Error(`OpenAI ${res.status}: ${body.slice(0, 300)}`);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw lastErr;
      continue;
    }
    const json = await res.json();
    return normalize(json);
  }
  throw lastErr;
}

// Распознавание через Gemini: аудио отправляется целиком, ответ — JSON со списком реплик.
async function transcribeGemini({ filePath, apiKey, model, prompt }) {
  if (!apiKey) throw new Error('не указан ключ Gemini');
  const audio = (await fs.promises.readFile(filePath)).toString('base64');
  const instruction =
    'Дословно расшифруй речь на этой аудиозаписи. Речь может быть на русском или казахском — ' +
    'пиши на том языке, на котором говорят, ничего не переводи и не пересказывай. ' +
    'Разбей текст на фразы и для каждой укажи начало и конец в секундах от начала этой записи. ' +
    'Если речи нет (тишина, шум, музыка), верни пустой массив. ' +
    (prompt ? `Контекст разговора: ${prompt}` : '');
  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'audio/webm', data: audio } }, { text: instruction }] }],
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: { start: { type: 'NUMBER' }, end: { type: 'NUMBER' }, text: { type: 'STRING' } },
          required: ['start', 'end', 'text'],
        },
      },
    },
  });
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await sleep(2000 * 2 ** (attempt - 1));
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' }, body });
    } catch (e) {
      lastErr = new Error(`нет связи с Gemini (${e.message})`);
      continue;
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      lastErr = new Error(`Gemini ${res.status}: ${t.slice(0, 300)}`);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw lastErr;
      continue;
    }
    const json = await res.json();
    const parts = (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts) || [];
    const raw = parts.map((p) => p.text || '').join('').trim();
    let items;
    try {
      items = JSON.parse(raw || '[]');
    } catch {
      return raw && !JUNK.test(raw) ? [{ start: 0, end: 0, text: raw }] : [];
    }
    return (Array.isArray(items) ? items : [])
      .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || Number(s.start) || 0, text: String(s.text || '').trim() }))
      .filter((s) => s.text && !JUNK.test(s.text));
  }
  throw lastErr;
}

function normalize(json) {
  if (Array.isArray(json.segments)) {
    return json.segments
      .filter((s) => !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.8))
      .filter((s) => !(s.compression_ratio > 2.6))
      .map((s) => ({ start: s.start, end: s.end, text: (s.text || '').trim() }))
      .filter((s) => s.text && !JUNK.test(s.text));
  }
  const text = (json.text || '').trim();
  if (!text || JUNK.test(text)) return [];
  return [{ start: 0, end: json.duration || 0, text }];
}

module.exports = { transcribeSegment };
