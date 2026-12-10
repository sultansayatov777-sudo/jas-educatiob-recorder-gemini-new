'use strict';
const {
  app, BrowserWindow, ipcMain, desktopCapturer, session, dialog, shell, systemPreferences, powerSaveBlocker,
} = require('electron');
const path = require('path');
const fs = require('fs');
const settings = require('./settings');
const { transcribeSegment } = require('./transcribe');
const { analyzeLesson } = require('./analyze');
const { mergeSegments, formatTranscript } = require('./merge');

// macOS: включаем захват системного звука (ScreenCaptureKit / CoreAudio tap).
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch('enable-features', 'MacLoopbackAudioForScreenShare,MacSckSystemAudioLoopbackOverride');
}

let win = null;
const sessions = new Map();

function limiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, res, rej } = queue.shift();
    fn().then(res, rej).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((res, rej) => { queue.push({ fn, res, rej }); next(); });
}
const limit = limiter(3);

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
const safeName = (s) => (s || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60);
const send = (ch, payload) => { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); };

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 780,
    minWidth: 900,
    minHeight: 620,
    title: 'JAS Lesson Recorder',
    backgroundColor: '#f5f5fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // запись не должна тормозить, когда окно свёрнуто
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('close', (e) => {
    if (sessions.size) {
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning',
        buttons: ['Не закрывать', 'Закрыть'],
        defaultId: 0,
        message: 'Идёт запись урока. Закрыть программу?',
        detail: 'Уже записанные фрагменты сохранятся в папке урока, но отчёт не будет создан.',
      });
      if (choice === 0) e.preventDefault();
    }
  });
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(['media', 'display-capture'].includes(perm)));
  // Звук всего компьютера (loopback). Видео берётся только формально и сразу останавливается.
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_req, callback) => {
      try {
        const sources = await desktopCapturer.getSources({ types: ['screen'] });
        callback({ video: sources[0], audio: 'loopback' });
      } catch (e) {
        console.error(e);
        callback({});
      }
    },
    { useSystemPicker: false },
  );
  createWindow();
});

app.on('window-all-closed', () => app.quit());

// ---------- Настройки ----------
ipcMain.handle('settings:get', () => settings.publicView());
ipcMain.handle('settings:set', (_e, s) => settings.set(s));
ipcMain.handle('dialog:chooseDir', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('shell:openPath', (_e, p) => shell.openPath(p));

// ---------- Разрешения (macOS) ----------
ipcMain.handle('perm:status', async () => {
  if (process.platform !== 'darwin') return { mic: 'granted', screen: 'granted' };
  let mic = systemPreferences.getMediaAccessStatus('microphone');
  if (mic === 'not-determined') mic = (await systemPreferences.askForMediaAccess('microphone')) ? 'granted' : 'denied';
  return { mic, screen: systemPreferences.getMediaAccessStatus('screen') };
});
ipcMain.handle('perm:openMac', (_e, what) => {
  const pane = what === 'mic' ? 'Privacy_Microphone' : 'Privacy_ScreenCapture';
  return shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
});

// ---------- Сессия записи ----------
ipcMain.handle('session:start', async (_e, { studentName }) => {
  const s = settings.get();
  const gem = s.transcribeModel.startsWith('gemini');
  if (!settings.getSecret(gem ? 'geminiKey' : 'openaiKey'))
    throw new Error(`Укажите ключ ${gem ? 'Gemini' : 'OpenAI'} во вкладке «Настройки».`);
  const id = [stamp(), safeName(s.managerName), safeName(studentName)].filter(Boolean).join('_');
  const dir = path.join(s.outputDir, id);
  await fs.promises.mkdir(path.join(dir, 'audio'), { recursive: true });
  sessions.set(id, {
    id, dir, studentName, startedAt: new Date(), segments: [], pending: new Set(), errors: [],
    blocker: powerSaveBlocker.start('prevent-app-suspension'),
  });
  return { sessionId: id, dir };
});

ipcMain.handle('session:segment', async (_e, seg) => {
  const ss = sessions.get(seg.sessionId);
  if (!ss) throw new Error('Сессия не найдена');
  const name = `${seg.speaker}_${String(seg.index).padStart(3, '0')}.webm`;
  const file = path.join(ss.dir, 'audio', name);
  await fs.promises.writeFile(file, Buffer.from(seg.data));
  if (seg.silent) return { skipped: true };

  const s = settings.get();
  const p = limit(() =>
    transcribeSegment({
      filePath: file,
      apiKey: settings.getSecret(s.transcribeModel.startsWith('gemini') ? 'geminiKey' : 'openaiKey'),
      model: s.transcribeModel,
      prompt: s.transcribePrompt,
    }),
  )
    .then((parts) => {
      for (const part of parts) {
        ss.segments.push({ speaker: seg.speaker, start: seg.startSec + part.start, end: seg.startSec + part.end, text: part.text });
      }
      send('transcript:update', { sessionId: ss.id, lines: mergeSegments(ss.segments) });
    })
    .catch((err) => {
      ss.errors.push(`${name}: ${err.message}`);
      send('session:error', { sessionId: ss.id, message: `Не удалось расшифровать ${name}: ${err.message}` });
    })
    .finally(() => ss.pending.delete(p));
  ss.pending.add(p);
  return { queued: true };
});

ipcMain.handle('session:stop', async (_e, { sessionId }) => {
  const ss = sessions.get(sessionId);
  if (!ss) throw new Error('Сессия не найдена');
  send('session:status', 'Дорасшифровываю последние фрагменты…');
  while (ss.pending.size) await Promise.allSettled([...ss.pending]);
  powerSaveBlocker.stop(ss.blocker);
  sessions.delete(sessionId);

  const s = settings.get();
  const lines = mergeSegments(ss.segments);
  const header =
    `Вводный урок JAS Education\nМенеджер: ${s.managerName || '—'}\nУченик: ${ss.studentName || '—'}\n` +
    `Дата: ${ss.startedAt.toLocaleString('ru-RU')}\n\n`;
  const transcript = formatTranscript(lines);
  await fs.promises.writeFile(path.join(ss.dir, 'transcript.txt'), header + transcript, 'utf8');

  let report = null;
  let reportError = null;
  if (!lines.length) {
    reportError = 'Речь не распознана, поэтому анализ не запускался.';
  } else {
    send('session:status', 'Анализирую урок по чек-листу…');
    try {
      const provider = s.analysisProvider;
      report = await analyzeLesson({
        provider,
        model: s.analysisModel,
        apiKey: settings.getSecret({ openai: 'openaiKey', gemini: 'geminiKey' }[provider] || 'anthropicKey'),
        checklist: s.checklist,
        transcript,
        managerName: s.managerName,
        studentName: ss.studentName,
      });
      await fs.promises.writeFile(path.join(ss.dir, 'report.md'), report, 'utf8');
    } catch (e) {
      reportError = `Анализ не удался: ${e.message}`;
    }
  }
  if (ss.errors.length) await fs.promises.writeFile(path.join(ss.dir, 'errors.txt'), ss.errors.join('\n'), 'utf8');
  return { dir: ss.dir, lines, report, reportError, errors: ss.errors };
});
