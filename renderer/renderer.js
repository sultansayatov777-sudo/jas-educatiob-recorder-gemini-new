'use strict';
const $ = (s) => document.querySelector(s);
const SILENCE_RMS = 0.008; // фрагменты тише этого порога не отправляются в распознавание
const isMac = api.platform === 'darwin';

let settings = null;
let rec = null;
let lastDir = null;

const errMsg = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const clock = (sec) => {
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600), m = String(Math.floor((t % 3600) / 60)).padStart(2, '0'), s = String(t % 60).padStart(2, '0');
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
};
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function setStatus(t) { $('#status').textContent = t || ''; }
function showError(t) {
  const d = document.createElement('div');
  d.textContent = t;
  $('#errors').appendChild(d);
}

// ---------- Вкладки ----------
document.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
}

// ---------- Настройки ----------
const form = $('#settingsForm');
function fillSettings() {
  for (const el of form.elements) {
    if (!el.name || el.type === 'password') continue;
    if (settings[el.name] !== undefined) el.value = settings[el.name];
  }
  form.openaiKey.value = '';
  form.anthropicKey.value = '';
  form.geminiKey.value = '';
  $('#geminiState').textContent = settings.hasGeminiKey ? '✓ сохранён' : '✗ не указан';
  $('#geminiState').className = 'state ' + (settings.hasGeminiKey ? 'ok' : 'no');
  $('#openaiState').textContent = settings.hasOpenaiKey ? '✓ сохранён' : '✗ не указан';
  $('#openaiState').className = 'state ' + (settings.hasOpenaiKey ? 'ok' : 'no');
  $('#anthropicState').textContent = settings.hasAnthropicKey ? '✓ сохранён' : '✗ не указан';
  $('#anthropicState').className = 'state ' + (settings.hasAnthropicKey ? 'ok' : 'no');
  $('#managerLabel').textContent = settings.managerName || 'не указан';
  $('#keyBanner').hidden = !!(hasTranscribeKey() && settings.managerName);
}

function hasTranscribeKey() {
  return String(settings.transcribeModel).startsWith('gemini') ? settings.hasGeminiKey : settings.hasOpenaiKey;
}

form.analysisProvider.addEventListener('change', () => {
  form.analysisModel.value = { openai: 'gpt-4.1', gemini: 'gemini-3.8-flash', anthropic: 'claude-sonnet-5-5' }[form.analysisProvider.value];
});
$('#chooseDir').addEventListener('click', async () => {
  const d = await api.chooseDir();
  if (d) form.outputDir.value = d;
});
$('#resetChecklist').addEventListener('click', () => { form.checklist.value = settings.defaultChecklist; });
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form).entries());
  settings = await api.saveSettings(data);
  fillSettings();
  $('#saved').textContent = 'Сохранено';
  setTimeout(() => ($('#saved').textContent = ''), 2000);
});

// ---------- Запись одной дорожки, нарезка на фрагменты ----------
class TrackRecorder {
  constructor(speaker, stream, meterEl, ctx) {
    this.speaker = speaker;
    this.stream = stream;
    this.meterEl = meterEl;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(this.analyser);
    this.buf = new Float32Array(this.analyser.fftSize);
    this.peak = 0;
    this.cur = null;
  }
  level() {
    this.analyser.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (const v of this.buf) sum += v * v;
    const rms = Math.sqrt(sum / this.buf.length);
    if (rms > this.peak) this.peak = rms;
    this.meterEl.style.width = Math.min(100, rms * 500) + '%';
  }
  begin() {
    const mr = new MediaRecorder(this.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 48000 });
    const chunks = [];
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const done = new Promise((r) => { mr.onstop = () => r(new Blob(chunks, { type: 'audio/webm' })); });
    mr.start();
    return { mr, done };
  }
  // Закрывает текущий фрагмент и (если cont) сразу начинает следующий.
  cut(cont) {
    const old = this.cur;
    const peak = this.peak;
    this.peak = 0;
    this.cur = cont ? this.begin() : null;
    old.mr.stop();
    return old.done.then((blob) => ({ blob, peak }));
  }
}

function rotate(final) {
  const r = rec;
  const idx = r.index;
  const startSec = r.segStart;
  const now = (performance.now() - r.t0) / 1000;
  for (const t of r.tracks) {
    const p = t
      .cut(!final)
      .then(async ({ blob, peak }) => {
        const data = await blob.arrayBuffer();
        return api.sendSegment({ sessionId: r.sessionId, speaker: t.speaker, index: idx, startSec, durationSec: now - startSec, silent: peak < SILENCE_RMS, data });
      })
      .catch((e) => showError(`Не удалось сохранить фрагмент: ${errMsg(e)}`));
    r.sends.push(p);
  }
  r.index++;
  r.segStart = now;
}

async function startRecording() {
  $('#errors').innerHTML = '';
  $('#resultCard').hidden = true;
  $('#transcript').innerHTML = '<p class="empty">Слушаю… первая расшифровка появится примерно через минуту.</p>';
  if (!hasTranscribeKey()) { showTab('settings'); return showError('Укажите ключ API для распознавания речи в настройках.'); }

  const btn = $('#recBtn');
  btn.disabled = true;
  setStatus('Подключаю микрофон и звук компьютера…');
  let mic, disp;
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    try {
      disp = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    } catch (e) {
      throw new Error(isMac
        ? 'Нет доступа к звуку компьютера. Разрешите «Запись экрана и системного звука» для JAS Lesson Recorder в настройках macOS и перезапустите программу.'
        : `Не удалось получить звук компьютера: ${errMsg(e)}`);
    }
    disp.getVideoTracks().forEach((t) => t.stop()); // экран не записываем
    const sysTracks = disp.getAudioTracks();
    if (!sysTracks.length) throw new Error('Звук компьютера недоступен. На Mac нужен macOS 13 или новее.');
    sysTracks[0].addEventListener('ended', () => showError('Захват звука компьютера прервался. Остановите и начните запись заново.'));

    const { sessionId, dir } = await api.startSession({ studentName: $('#student').value.trim() });
    const ctx = new AudioContext();
    rec = {
      sessionId, dir, ctx, streams: [mic, disp], sends: [], index: 1, segStart: 0, t0: performance.now(),
      tracks: [
        new TrackRecorder('manager', mic, $('#meterMic'), ctx),
        new TrackRecorder('client', new MediaStream(sysTracks), $('#meterSys'), ctx),
      ],
    };
    rec.tracks.forEach((t) => (t.cur = t.begin()));
    rec.segTimer = setInterval(() => rotate(false), (settings.segmentSeconds || 60) * 1000);
    rec.meterTimer = setInterval(() => {
      rec.tracks.forEach((t) => t.level());
      $('#clock').textContent = clock((performance.now() - rec.t0) / 1000);
    }, 100);

    btn.textContent = '■ Остановить и проанализировать';
    btn.classList.add('recording');
    $('#student').disabled = true;
    setStatus('Идёт запись');
  } catch (e) {
    [mic, disp].forEach((s) => s && s.getTracks().forEach((t) => t.stop()));
    showError(errMsg(e));
    setStatus('');
  } finally {
    btn.disabled = false;
  }
}

async function stopRecording() {
  const r = rec;
  const btn = $('#recBtn');
  btn.disabled = true;
  clearInterval(r.segTimer);
  clearInterval(r.meterTimer);
  rotate(true);
  setStatus('Сохраняю запись…');
  await Promise.allSettled(r.sends);
  r.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  r.ctx.close();
  rec = null;
  $('#meterMic').style.width = '0';
  $('#meterSys').style.width = '0';

  try {
    const res = await api.stopSession({ sessionId: r.sessionId });
    lastDir = res.dir;
    renderTranscript(res.lines);
    $('#resultCard').hidden = false;
    $('#report').innerHTML = res.report ? renderMarkdown(res.report) : `<p>${esc(res.reportError || 'Отчёт не создан.')}</p>`;
    setStatus('Готово. Запись, расшифровка и отчёт сохранены в папке урока.');
    $('#resultCard').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    showError(errMsg(e));
    setStatus('');
  } finally {
    btn.disabled = false;
    btn.textContent = '● Начать запись';
    btn.classList.remove('recording');
    $('#student').disabled = false;
  }
}

$('#recBtn').addEventListener('click', () => (rec ? stopRecording() : startRecording()));
$('#openDir').addEventListener('click', () => lastDir && api.openPath(lastDir));
$('#openMacScreen').addEventListener('click', () => api.openMacPrivacy('screen'));

// ---------- Живая расшифровка ----------
function renderTranscript(lines) {
  const box = $('#transcript');
  if (!lines || !lines.length) { box.innerHTML = '<p class="empty">Речь пока не распознана.</p>'; return; }
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.innerHTML = lines
    .map((l) => `<div class="line"><time>${clock(l.start)}</time><b class="${l.speaker}">${esc(l.label)}</b><span>${esc(l.text)}</span></div>`)
    .join('');
  if (atBottom) box.scrollTop = box.scrollHeight;
}
api.onTranscript((d) => { if (rec && d.sessionId === rec.sessionId) renderTranscript(d.lines); });
api.onStatus((t) => setStatus(t));
api.onError((d) => showError(d.message));

// ---------- Старт ----------
(async function init() {
  settings = await api.getSettings();
  fillSettings();
  if (!settings.managerName || !hasTranscribeKey()) showTab('settings');
  if (isMac) {
    const p = await api.permissions();
    $('#macBanner').hidden = p.screen === 'granted';
  }
})();
