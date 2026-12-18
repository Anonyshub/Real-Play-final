'use strict';
// Provider-independent OCR/vision interface for match-result screenshots.
// No fake extraction: if no engine is configured, we return an honest
// "not_configured" result and the caller falls back to manual entry.

const fs = require('fs');
const path = require('path');

function hasTesseract() {
  try { require.resolve('tesseract.js'); return true; } catch (_) { return false; }
}

function normalizeName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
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

async function extractWithHttp(imagePath) {
  const url = process.env.OCR_API_URL;
  if (!url) return null;
  const key = process.env.OCR_API_KEY || '';
  const buf = fs.readFileSync(imagePath);
  const body = {
    image_base64: buf.toString('base64'),
    filename: path.basename(imagePath),
    mime: imagePath.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg',
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, key ? { 'Authorization': `Bearer ${key}` } : {}),
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new Error('OCR API request failed');
  // Expected shape: { rows: [{ name, position, kills, confidence }] } or { text }
  if (Array.isArray(json.rows)) return { engine: 'http', rows: json.rows, rawText: json.text || '' };
  if (typeof json.text === 'string') return { engine: 'http', rows: parseTextRows(json.text), rawText: json.text };
  return { engine: 'http', rows: [], rawText: '' };
}

async function extractWithTesseract(imagePath) {
  if (!hasTesseract()) return null;
  const { createWorker } = require('tesseract.js');
  const worker = await createWorker(process.env.OCR_LANG || 'eng');
  try {
    const { data } = await worker.recognize(imagePath);
    const text = String((data && data.text) || '');
    return { engine: 'tesseract.js', rows: parseTextRows(text), rawText: text, confidence: data ? data.confidence : null };
  } finally {
    try { await worker.terminate(); } catch (_) {}
  }
}

// Best-effort line parser for common "rank name kills" result screenshots.
// This is intentionally conservative: uncertain rows are flagged for admin review.
function parseTextRows(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    // try: "1 PlayerName 5" or "#1 PlayerName Kills: 5"
    let m = line.match(/^\s*#?(\d{1,2})\s+(.+?)\s+(?:kills?\s*[:\-]?\s*)?(\d{1,2})\s*$/i);
    if (m) {
      rows.push({ position: Number(m[1]), name: m[2].trim(), kills: Number(m[3]), confidence: 0.55, raw: line });
      continue;
    }
    // try: "PlayerName  5 kills"
    m = line.match(/^(.+?)\s+(?:kills?\s*[:\-]?\s*)(\d{1,2})\s*$/i);
    if (m && !/^\d+$/.test(m[1].trim())) {
      rows.push({ position: null, name: m[1].trim(), kills: Number(m[2]), confidence: 0.4, raw: line });
      continue;
    }
  }
  return rows;
}

async function extractResultScreenshot(imagePath) {
  // Priority: explicit HTTP OCR API, then local tesseract.js if installed.
  try {
    const http = await extractWithHttp(imagePath);
    if (http) return { ok: true, ...http };
  } catch (e) {
    return { ok: false, engine: 'http', error: String(e && e.message || e), rows: [], rawText: '' };
  }
  try {
    const tess = await extractWithTesseract(imagePath);
    if (tess) return { ok: true, ...tess };
  } catch (e) {
    return { ok: false, engine: 'tesseract.js', error: String(e && e.message || e), rows: [], rawText: '' };
  }
  return {
    ok: false,
    engine: null,
    notConfigured: true,
    error: 'OCR engine not configured. Set OCR_API_URL (and optional OCR_API_KEY) or install tesseract.js. Manual result entry is available.',
    rows: [],
    rawText: '',
  };
}

function matchRowsToRoster(extractedRows, roster, { perKill = 0, prizeMap = new Map() } = {}) {
  const rosterById = new Map(roster.map((p) => [String(p.userId), p]));
  const used = new Set();
  const matched = [];
  const uncertain = [];
  const unmatched = [];

  for (const row of (Array.isArray(extractedRows) ? extractedRows : [])) {
    const name = String(row.name || row.player || row.username || '').trim();
    const position = row.position == null ? null : Number(row.position);
    const kills = row.kills == null ? null : Number(row.kills);
    const base = { screenshotName: name, position, kills, confidence: Number(row.confidence || 0), raw: row.raw || '' };

    if (!name) { unmatched.push(Object.assign(base, { reason: 'empty_name' })); continue; }

    // Exact normalized match on inGameName / username.
    let exact = roster.filter((p) => !used.has(String(p.userId)) && (normalizeName(p.inGameName) === normalizeName(name) || normalizeName(p.username) === normalizeName(name)));
    if (exact.length === 1) {
      const p = exact[0]; used.add(String(p.userId));
      matched.push(Object.assign(base, buildMatchedRow(p, position, kills, perKill, prizeMap, 1, 'exact')));
      continue;
    }
    if (exact.length > 1) {
      uncertain.push(Object.assign(base, { reason: 'duplicate_exact_match', candidates: exact.map((p) => pickPlayer(p)) }));
      continue;
    }

    // Conservative fuzzy match.
    const scored = roster
      .filter((p) => !used.has(String(p.userId)))
      .map((p) => {
        const s1 = similarity(name, p.inGameName);
        const s2 = similarity(name, p.username);
        return { p, score: Math.max(s1, s2) };
      })
      .filter((x) => x.score >= 0.82)
      .sort((a, b) => b.score - a.score);

    if (scored.length === 1 || (scored.length > 1 && scored[0].score >= 0.92 && (scored[0].score - scored[1].score) >= 0.08)) {
      const p = scored[0].p; used.add(String(p.userId));
      matched.push(Object.assign(base, buildMatchedRow(p, position, kills, perKill, prizeMap, scored[0].score, 'fuzzy')));
      continue;
    }
    if (scored.length > 0) {
      uncertain.push(Object.assign(base, { reason: 'ambiguous_match', candidates: scored.slice(0, 3).map((x) => Object.assign(pickPlayer(x.p), { score: Number(x.score.toFixed(3)) })) }));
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
    suggested: {
      userId: String(p.userId),
      position: safePos,
      kills: safeKills,
      killReward,
      positionReward,
      totalReward,
    },
  };
}

module.exports = {
  extractResultScreenshot,
  matchRowsToRoster,
  parseTextRows,
  normalizeName,
  similarity,
};
