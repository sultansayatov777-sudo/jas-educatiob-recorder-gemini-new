'use strict';
// Анализ урока по чек-листу через Claude (Anthropic) или OpenAI.

const SYSTEM = `Ты — руководитель отдела качества образовательного центра JAS Education (подготовка к ЕНТ в Казахстане).
Ты проверяешь, как менеджер провёл вводный урок с учеником и/или родителем.
Транскрипт получен автоматическим распознаванием речи, в нём бывают ошибки и пропуски — не придирайся к словам, оценивай смысл.
Реплики помечены «Менеджер» (микрофон менеджера) и «Клиент» (ученик или родитель). Разговор может идти на русском и казахском.
Не выдумывай то, чего нет в транскрипте. Если пункт нельзя проверить, так и напиши.
Отвечай на русском языке в Markdown.`;

function buildPrompt({ checklist, transcript, managerName, studentName }) {
  return `Менеджер: ${managerName || 'не указан'}
Ученик: ${studentName || 'не указан'}

ЧЕК-ЛИСТ:
${checklist}

ТРАНСКРИПТ:
${transcript}

Сделай отчёт строго в таком виде:

## Итоговая оценка: X/100
Одно-два предложения общего вывода.

## Чек-лист
Таблица: | № | Пункт | Выполнено (Да / Частично / Нет) | Доказательство (короткая цитата с таймкодом) | Комментарий |

## Что получилось хорошо
2–4 пункта.

## Что улучшить
3–5 конкретных пунктов, к каждому — пример, как можно было сказать.

## Данные клиента
- Текущий балл / уровень:
- Целевой балл:
- Вузы и факультеты:
- Сколько времени до ЕНТ:
- Кто принимает решение:
- Возражения:
- Итог разговора (оплатил / забронировал / думает / отказ) и следующий шаг:`;
}

async function analyzeLesson({ provider, model, apiKey, checklist, transcript, managerName, studentName }) {
  const names = { openai: 'OpenAI', gemini: 'Gemini', anthropic: 'Anthropic' };
  if (!apiKey) throw new Error(`не указан ключ ${names[provider] || provider} для анализа`);
  const prompt = buildPrompt({ checklist, transcript, managerName, studentName });

  if (provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }] }),
    });
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = await res.json();
    return json.choices[0].message.content;
  }

  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
      }),
    });
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = await res.json();
    const parts = (json.candidates && json.candidates[0] && json.candidates[0].content && json.candidates[0].content.parts) || [];
    const text = parts.map((p) => p.text || '').join('\n').trim();
    if (!text) throw new Error('Gemini вернул пустой ответ');
    return text;
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 4000, system: SYSTEM, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  return json.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
}

module.exports = { analyzeLesson };
