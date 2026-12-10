'use strict';
// Склейка реплик двух дорожек (менеджер / клиент) в один диалог по времени.
const LABELS = { manager: 'Менеджер', client: 'Клиент' };

function mergeSegments(segments) {
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const lines = [];
  for (const s of sorted) {
    const prev = lines[lines.length - 1];
    if (prev && prev.speaker === s.speaker && s.start - prev.end < 4) {
      prev.text += ' ' + s.text;
      prev.end = Math.max(prev.end, s.end);
    } else {
      lines.push({ speaker: s.speaker, label: LABELS[s.speaker] || s.speaker, start: s.start, end: s.end, text: s.text });
    }
  }
  return lines;
}

function clock(sec) {
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600);
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, '0');
  const s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function formatTranscript(lines) {
  return lines.map((l) => `[${clock(l.start)}] ${l.label}: ${l.text}`).join('\n');
}

module.exports = { mergeSegments, formatTranscript, clock };
