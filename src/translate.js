const axios = require('axios');
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GROQ_API_KEY   = process.env.GROQ_API_KEY;
// Free-tier limits are per model, so rotate through several; override with GEMINI_MODELS / GROQ_MODELS (comma separated).
const GEMINI_MODELS = (process.env.GEMINI_MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.6-flash').split(',').map(s => s.trim()).filter(Boolean);
const GROQ_MODELS   = (process.env.GROQ_MODELS || 'openai/gpt-oss-120b,openai/gpt-oss-20b').split(',').map(s => s.trim()).filter(Boolean);
const RULE = 'You are a world-class interpreter for Thai-Korean business. Translate naturally and politely, keep the meaning, numbers, dates, names and line breaks exactly. Output ONLY the translated text, no notes, no quotes, no romanization.';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const diag = { last: null, counts: {} };            // exposed on /status so failures are visible
function bad(reason, detail) {
  diag.counts[reason] = (diag.counts[reason] || 0) + 1;
  diag.last = { t: Date.now(), reason, detail: String(detail || '').slice(0, 160) };
}

function expandThaiDates(t) {
  const M = ['','January','February','March','April','May','June','July','August','September','October','November','December'];
  return t.replace(/(\d{1,2})\/(\d{1,2})\/(\d{4})/g, (_, d, m, y) => {
    const mi = parseInt(m, 10); if (mi < 1 || mi > 12) return _; return parseInt(d) + ' ' + M[mi] + ' ' + y; });
}
// Remove only scripts that do not belong in the answer (keep punctuation, digits, Latin, emoji).
function cleanKorean(t) { return t.replace(/[฀-๿぀-ヿ㐀-鿿]/g, '').replace(/[ \t]+\n/g, '\n').trim(); }
function cleanThai(t)   { return t.replace(/[가-힯ᄀ-ᇿ㄰-㆏぀-ヿ㐀-鿿]/g, '').replace(/[ \t]+\n/g, '\n').trim(); }
const stripFence = s => s.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '').trim();

async function geminiOnce(model, prompt) {
  const r = await axios.post('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
    { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, maxOutputTokens: 2000 } },
    { headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY }, timeout: 20000 });
  const parts = r.data?.candidates?.[0]?.content?.parts || [];
  const o = parts.map(p => p.text || '').join('').trim();
  if (!o) throw Object.assign(new Error('empty:' + (r.data?.candidates?.[0]?.finishReason || r.data?.promptFeedback?.blockReason || '?')), { code: 'empty' });
  return stripFence(o);
}
let geminiOffUntil = 0;   // Gemini rejects some server regions (400 'location not supported'): skip it for a while and use Groq directly
async function gemini(prompt) {
  if (!GEMINI_API_KEY || Date.now() < geminiOffUntil) return null;
  for (const model of GEMINI_MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { const o = await geminiOnce(model, prompt); console.log('[TR] gemini ok ' + model); return o; }
      catch (e) {
        const st = e.response?.status, msg = e.response?.data?.error?.message ?? e.message;
        bad(st ? 'gemini_' + st : 'gemini_' + (e.code || 'err'), model + ': ' + msg);
        console.error('[TR] gemini ' + model + ' ' + (st || '') + ' ' + String(msg).slice(0, 120));
        if (st === 400 || st === 401 || st === 403) { if (/location/i.test(String(msg))) geminiOffUntil = Date.now() + 3600000; return null; }             // bad key / request: other models will not help
        if (st === 429 || st >= 500 || !st) { if (attempt === 0 && st !== 429) { await sleep(700); continue; } break; } // 429 → next model right away
        break;
      }
    }
  }
  return null;
}
async function groq(system, text) {
  if (!GROQ_API_KEY) return null;
  for (const model of GROQ_MODELS) {
    try {
      const r = await axios.post('https://api.groq.com/openai/v1/chat/completions',
        { model, messages: [{ role: 'system', content: system }, { role: 'user', content: text }], temperature: 0.1, max_tokens: 1500 },
        { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + GROQ_API_KEY }, timeout: 25000 });
      const o = (r.data?.choices?.[0]?.message?.content || '').trim();
      if (o) { console.log('[TR] groq ok ' + model); return stripFence(o); }
    } catch (e) { bad('groq_' + (e.response?.status || 'err'), model + ': ' + (e.response?.data?.error?.message ?? e.message)); console.error('[TR] groq ' + model, e.response?.status, e.message); }
  }
  return null;
}

async function run(text, toName, toLang) {
  const system = RULE + '\n\nTranslate into ' + toName + (toLang === 'ko' ? ' (Hangul, formal polite 합쇼체/해요체). Proper nouns may stay in English.' : ' (Thai script, formal polite). Proper nouns may stay in English.');
  const raw = await gemini(system + '\n\nText:\n' + text) || await groq(system, text);
  if (!raw) return null;
  const out = toLang === 'ko' ? cleanKorean(raw) : cleanThai(raw);
  if (!out) { bad('clean_empty', raw.slice(0, 60)); return null; }
  return out;
}

/* Nothing to translate: only @mentions, links, emoji, numbers or punctuation */
function nothingToTranslate(text) {
  const t = text.replace(/https?:\/\/\S+/g, '').replace(/@\S+/g, '').replace(/[\p{Extended_Pictographic}\p{P}\p{S}\p{N}\s]/gu, '');
  return t.length === 0;
}

async function translateAll(text) {
  if (nothingToTranslate(text)) return { skip: true };
  text = text.replace(/(\d{1,3})\s*-\s*(\d{1,3})/g, '$1~$2');
  text = expandThaiDates(text);
  const thCnt = (text.match(/[฀-๿]/g) || []).length;
  const krCnt = (text.match(/[가-힣ᄀ-ᇿ㄰-㆏]/g) || []).length;
  if (thCnt > 0 && thCnt >= krCnt) { const k = await run(text, 'Korean', 'ko'); return k ? { kr: k, th: null } : null; }
  if (krCnt > 0)                   { const t = await run(text, 'Thai', 'th');   return t ? { kr: null, th: t } : null; }
  if (/[a-zA-Z]/.test(text))       { const t = await run(text, 'Thai', 'th');   return t ? { kr: null, th: t } : null; }
  return { skip: true };
}
module.exports = { translateAll, diag };
