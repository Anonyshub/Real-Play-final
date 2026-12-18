'use strict';
// Provider-independent vision/OCR interface for match-result screenshots.
// Real provider: Gemini Vision (GEMINI_API_KEY). Optional HTTP adapter (OCR_API_URL).
// No fake extraction. Never logs API keys. Never fabricates rows.

const fs = require('fs');
const path = require('path');

const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

function normalizeName(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .toLowerCase()
    .replace(/[\s\-_\.|]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function looseName(s) {
  // Conservative comparison form only. Never overwrite the original extracted name.
  return normalizeName(s)
    .replace(/[0]/g, 'o')
    .replace(/[1l|!]/g, 'i')
    .replace(/[5$]/g, 's')
    .replace(/[8]/g, 'b')
    .replace(/[^a-z0-9\u0900-\u097f ]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshtein(a, b) {
  a = String(a || ''); b = String(b || '');
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function similarity(a, b) {
  a = normalizeName(a); b = normalizeName(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const dist = levenshtein(a, b);
  return 1 - (dist / Math.max(a.length, b.length));
}

function scoreNameMatch(extracted, candidate) {
  const eNorm = normalizeName(extracted);
  const cNorm = normalizeName(candidate);
  const eLoose = looseName(extracted);
  const cLoose = looseName(candidate);
  if (!eNorm || !cNorm) return { score: 0, kind: 'none' };
  if (eNorm === cNorm) return { score: 1, kind: 'exact_normalized' };
  if (eLoose && cLoose && eLoose === cLoose) return { score: 0.97, kind: 'decorative_normalized' };
  const s1 = similarity(eNorm, cNorm);
  const s2 = (eLoose && cLoose) ? similarity(eLoose, cLoose) : 0;
  const score = Math.max(s1, s2);
  return { score, kind: score >= 0.9 ? 'fuzzy_strong' : (score >= 0.82 ? 'fuzzy' : 'weak') };
}

function parseJsonFromText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) {}
  const m = raw.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch (_) {} }
  return null;
}

function validateRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => {
    const name = String((r && (r.name ?? r.ign ?? r.player ?? r.username)) || '').trim();
    const position = (r && r.position != null && r.position !== '') ? Number(r.position) : ((r && r.rank != null && r.rank !== '') ? Number(r.rank) : null);
    const kills = (r && r.kills != null && r.kills !== '') ? Number(r.kills) : null;
    const confidence = (r && r.confidence != null && r.confidence !== '') ? Number(r.confidence) : null;
    return {
      name,
      position: Number.isFinite(position) ? Math.floor(position) : null,
      kills: Number.isFinite(kills) ? Math.floor(kills) : null,
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : null,
      raw: String((r && r.raw) || ''),
      uncertain: !!(r && r.uncertain),
    };
  }).filter((r) => r.name || r.position != null || r.kills != null);
}

function parseTextRows(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    let m = line.match(/^\s*#?(\d{1,2})\s+(.+?)\s+(?:kills?\s*[:\-]?\s*)?(\d{1,2})\s*$/i);
    if (m) { rows.push({ name: m[2].trim(), position: Number(m[1]), kills: Number(m[3]), confidence: 0.45, raw: line, uncertain: true }); continue; }
    m = line.match(/^(.+?)\s+(?:kills?\s*[:\-]?\s*)(\d{1,2})\s*$/i);
    if (m && !/^\d+$/.test(m[1].trim())) { rows.push({ name: m[1].trim(), position: null, kills: Number(m[2]), confidence: 0.35, raw: line, uncertain: true }); continue; }
  }
  return rows;
}

async function extractWithGemini(imagePath, { roster = [] } = {}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const buf = fs.readFileSync(imagePath);
  const mime = imagePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
  const rosterHint = roster.slice(0, 200).map((p) => ({ userId: String(p.userId), username: p.username || '', inGameName: p.inGameName || '' }));
  const prompt = [
    'You extract esports match result rows from a screenshot.',
    'Return ONLY JSON with shape: {"rows":[{"name":"exact visible IGN","position":1,"kills":2,"confidence":0.0,"uncertain":false}]}',
    'Rules:',
    '- Extract every visible player row.',
    '- Preserve the exact visible IGN text as closely as possible (including stylised unicode/symbols). Do not normalize it.',
    '- position and kills must be integers or null if not visible.',
    '- confidence is 0..1. uncertain true when unclear.',
    '- Never fabricate players, positions, or kills. If unreadable, omit or set null and uncertain true.',
    '- Ignore headers/ads; only player result rows.',
    'Known joined roster for this match (for context only; do not invent rows):',
    JSON.stringify(rosterHint),
  ].join('\n');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [{ parts: [
      { text: prompt },
      { inline_data: { mime_type: mime, data: buf.toString('base64') } },
    ] }],
    generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(5000, Number(process.env.OCR_TIMEOUT_MS || 30000)));
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = json && json.error && json.error.message ? String(json.error.message) : `Gemini request failed (${res.status})`;
    throw new Error(msg);
  }
  const text = (((json || {}).candidates || [])[0] || {}).content && (((json.candidates[0].content.parts) || [])[0] || {}).text || '';
  const parsed = parseJsonFromText(text);
  if (!parsed || !Array.isArray(parsed.rows)) {
    // try text parse as a last resort
    const rows = parseTextRows(text);
    if (rows.length) return { engine: 'gemini', model, rows, rawText: text, warning: 'Provider returned non-schema JSON; rows parsed conservatively.' };
    throw new Error('Gemini returned invalid JSON/result schema.');
  }
  return { engine: 'gemini', model, rows: validateRows(parsed.rows), rawText: text };
}

async function extractWithHttp(imagePath, { roster = [] } = {}) {
  const url = process.env.OCR_API_URL;
  if (!url) return null;
  const key = process.env.OCR_API_KEY || '';
  const buf = fs.readFileSync(imagePath);
  const body = {
    image_base64: buf.toString('base64'),
    filename: path.basename(imagePath),
    mime: imagePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
    roster: roster.slice(0, 200).map((p) => ({ userId: String(p.userId), username: p.username || '', inGameName: p.inGameName || '' })),
  };
  const res = await fetch(url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { 'Authorization': `Bearer ${key}` } : {}), body: JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new Error('OCR API request failed');
  if (Array.isArray(json.rows)) return { engine: 'http', model: json.model || null, rows: validateRows(json.rows), rawText: String(json.text || '') };
  if (typeof json.text === 'string') return { engine: 'http', model: json.model || null, rows: parseTextRows(json.text), rawText: json.text };
  return { engine: 'http', model: json.model || null, rows: [], rawText: '' };
}

async function extractResultScreenshot(imagePath, opts = {}) {
  try {
    const gem = await extractWithGemini(imagePath, opts);
    if (gem) return { ok: true, ...gem };
  } catch (e) {
    return { ok: false, engine: 'gemini', model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL, error: String(e && e.message || e), rows: [], rawText: '' };
  }
  try {
    const http = await extractWithHttp(imagePath, opts);
    if (http) return { ok: true, ...http };
  } catch (e) {
    return { ok: false, engine: 'http', error: String(e && e.message || e), rows: [], rawText: '' };
  }
  return {
    ok: false,
    engine: null,
    notConfigured: true,
    error: 'OCR engine not configured. Set GEMINI_API_KEY (and optional GEMINI_MODEL) on the backend, or set OCR_API_URL. Manual result entry is available.',
    rows: [],
    rawText: '',
  };
}

function matchRowsToRoster(extractedRows, roster, { perKill = 0, prizeMap = new Map() } = {}) {
  const used = new Set();
  const matched = [];
  const uncertain = [];
  const unmatched = [];

  for (const row of (Array.isArray(extractedRows) ? extractedRows : [])) {
    const name = String(row.name || row.player || row.username || '').trim();
    const position = row.position == null ? null : Number(row.position);
    const kills = row.kills == null ? null : Number(row.kills);
    const base = { screenshotName: name, position, kills, confidence: row.confidence == null ? null : Number(row.confidence), raw: row.raw || '', uncertain: !!row.uncertain, source: row.source || null };

    if (!name) { unmatched.push(Object.assign(base, { reason: 'empty_name' })); continue; }

    const candidates = roster
      .filter((p) => !used.has(String(p.userId)))
      .map((p) => {
        const ign = scoreNameMatch(name, p.inGameName);
        const user = scoreNameMatch(name, p.username);
        const best = ign.score >= user.score ? { score: ign.score, kind: ign.kind, field: 'inGameName' } : { score: user.score, kind: user.kind, field: 'username' };
        return { p, ...best };
      })
      .sort((a, b) => b.score - a.score);

    const top = candidates[0];
    const second = candidates[1];
    const exact = candidates.filter((c) => c.score === 1);

    if (exact.length === 1) {
      const p = exact[0].p; used.add(String(p.userId));
      matched.push(Object.assign(base, buildMatchedRow(p, position, kills, perKill, prizeMap, exact[0].score, 'exact')));
      continue;
    }
    if (exact.length > 1) {
      uncertain.push(Object.assign(base, { reason: 'duplicate_exact_match', candidates: exact.map((c) => pickPlayer(c.p)) }));
      continue;
    }
    if (top && top.score >= 0.92 && (!second || (top.score - second.score) >= 0.08)) {
      const p = top.p; used.add(String(p.userId));
      matched.push(Object.assign(base, buildMatchedRow(p, position, kills, perKill, prizeMap, top.score, top.kind)));
      continue;
    }
    if (top && top.score >= 0.82) {
      uncertain.push(Object.assign(base, { reason: 'ambiguous_match', candidates: candidates.slice(0, 4).filter((c) => c.score >= 0.75).map((c) => Object.assign(pickPlayer(c.p), { score: Number(c.score.toFixed(3)), matchKind: c.kind })) }));
      continue;
    }
    unmatched.push(Object.assign(base, { reason: 'not_in_joined_roster' }));
  }

  const missingFromScreenshot = roster.filter((p) => !used.has(String(p.userId))).map((p) => pickPlayer(p));
  return { matched, uncertain, unmatched, missingFromScreenshot };
}

function pickPlayer(p) {
  return { userId: String(p.userId), username: p.username || '', inGameName: p.inGameName || '' };
}

function buildMatchedRow(p, position, kills, perKill, prizeMap, matchScore, matchType) {
  const safeKills = Number.isFinite(kills) && kills >= 0 ? Math.floor(kills) : null;
  const safePos = Number.isFinite(position) && position > 0 ? Math.floor(position) : null;
  const killReward = safeKills == null ? null : (safeKills * perKill);
  const positionReward = safePos == null ? null : (prizeMap.get(safePos) || 0);
  const totalReward = (killReward == null || positionReward == null) ? null : (killReward + positionReward);
  return {
    userId: String(p.userId),
    username: p.username || '',
    inGameName: p.inGameName || '',
    matchScore: Number(Number(matchScore).toFixed(3)),
    matchType,
    suggested: { userId: String(p.userId), position: safePos, kills: safeKills, killReward, positionReward, totalReward },
  };
}

function mergeExtractedRows(extractedBatches) {
  // extractedBatches: [{ screenshotId, filename, rows: [...] }]
  const byUser = new Map();
  const noUser = [];
  for (const batch of (Array.isArray(extractedBatches) ? extractedBatches : [])) {
    for (const row of (Array.isArray(batch.rows) ? batch.rows : [])) {
      const item = Object.assign({}, row, { sources: [ { screenshotId: batch.screenshotId, filename: batch.filename } ] });
      const uid = String(row.userId || (row.suggested && row.suggested.userId) || '');
      if (!uid) { noUser.push(item); continue; }
      const prev = byUser.get(uid);
      if (!prev) { byUser.set(uid, item); continue; }
      prev.sources.push({ screenshotId: batch.screenshotId, filename: batch.filename });
      // conflict detection
      const pPos = prev.suggested ? prev.suggested.position : prev.position;
      const nPos = item.suggested ? item.suggested.position : item.position;
      const pKills = prev.suggested ? prev.suggested.kills : prev.kills;
      const nKills = item.suggested ? item.suggested.kills : item.kills;
      const same = (pPos == null || nPos == null || pPos === nPos) && (pKills == null || nKills == null || pKills === nKills);
      if (!same) {
        prev.conflict = true;
        prev.conflicts = prev.conflicts || [];
        prev.conflicts.push({ screenshotId: batch.screenshotId, filename: batch.filename, position: nPos, kills: nKills, screenshotName: item.screenshotName || item.name || '' });
      } else {
        // fill missing values, but never add kills / never change confirmed values
        if (prev.suggested) {
          if (prev.suggested.position == null && nPos != null) prev.suggested.position = nPos;
          if (prev.suggested.kills == null && nKills != null) prev.suggested.kills = nKills;
        }
      }
    }
  }
  return { merged: [...byUser.values()], unmatchedRows: noUser };
}

module.exports = {
  extractResultScreenshot,
  matchRowsToRoster,
  mergeExtractedRows,
  parseTextRows,
  normalizeName,
  looseName,
  similarity,
  scoreNameMatch,
  validateRows,
};
