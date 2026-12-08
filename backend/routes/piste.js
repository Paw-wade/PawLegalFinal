'use strict';

const express = require('express');
const router = express.Router();
const piste = require('../services/pisteService');
const { protect } = require('../middleware/auth');

// GET /api/piste/healthcheck — sans auth, localhost uniquement
router.get('/healthcheck', async (req, res) => {
  const ip = req.ip || req.connection?.remoteAddress || '';
  const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  if (!isLocal) return res.status(403).json({ error: 'Acces restreint au reseau local.' });

  const results = {};

  // Judilibre
  try {
    results.judilibre = await piste.ping();
    results.judilibre.ok = true;
  } catch (err) {
    results.judilibre = { ok: false, error: err.message };
  }

  // Legifrance
  try {
    const { getPisteToken, clearPisteTokenCache } = require('../lib/auth');
    const nodeFetch = require('node-fetch');
    const base = String(process.env.LEGIFRANCE_API_URL || '').replace(/\/+$/, '');
    const token = await getPisteToken();
    const body = {
      fond: 'CODE_DATE',
      recherche: {
        champs: [{ typeChamp: 'ALL', criteres: [{ typeRecherche: 'EXACTE', valeur: 'CESEDA' }] }],
        pageNumber: 1,
        pageSize: 1,
        sort: 'PERTINENCE',
        typePagination: 'DEFAUT',
      },
    };
    const lfHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', accept: 'application/json' };
    if (process.env.PISTE_API_KEY) lfHeaders['X-Gravitee-Api-Key'] = process.env.PISTE_API_KEY;
    const lfRes = await nodeFetch(`${base}/search`, { method: 'POST', headers: lfHeaders, body: JSON.stringify(body) });
    const rawText = await lfRes.text();
    let parsed;
    try { parsed = JSON.parse(rawText); } catch { parsed = null; }
    results.legifrance = {
      ok: lfRes.ok && parsed !== null,
      httpStatus: lfRes.status,
      configured: !!process.env.LEGIFRANCE_API_URL,
      rawPreview: rawText.slice(0, 300),
    };
  } catch (err) {
    results.legifrance = { ok: false, configured: !!process.env.LEGIFRANCE_API_URL, error: err.message };
  }

  const allOk = Object.values(results).every((r) => r.ok);
  res.status(allOk ? 200 : 207).json({ ok: allOk, results });
});

router.use(protect);

// GET /api/piste/ping
router.get('/ping', async (req, res) => {
  try {
    const data = await piste.ping();
    res.json({ ok: true, data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/piste/legifrance/search
// body: { query, nature?, fond?, pageNumber?, pageSize? }
router.post('/legifrance/search', async (req, res) => {
  try {
    const data = await piste.legifrance.search(req.body);
    res.json(data);
  } catch (err) {
    console.error('[PISTE/Légifrance]', err.message);
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

// POST /api/piste/legifrance/article
// body: { textId }
router.post('/legifrance/article', async (req, res) => {
  try {
    const data = await piste.legifrance.getArticle(req.body.textId);
    res.json(data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

// POST /api/piste/legifrance/code
// body: { textId }
router.post('/legifrance/code', async (req, res) => {
  try {
    const data = await piste.legifrance.getCode(req.body.textId);
    res.json(data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

// POST /api/piste/legifrance/loi
// body: { textId }
router.post('/legifrance/loi', async (req, res) => {
  try {
    const data = await piste.legifrance.getLoi(req.body.textId);
    res.json(data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

// GET /api/piste/judilibre/search?query=...&chamber=...&page=0&page_size=10
router.get('/judilibre/search', async (req, res) => {
  try {
    const { query, chamber, theme, type, date_start, date_end, page, page_size } = req.query;
    const data = await piste.judilibre.search({
      query,
      chamber,
      theme,
      type,
      date_start,
      date_end,
      page: page ? parseInt(page, 10) : 0,
      page_size: page_size ? parseInt(page_size, 10) : 10,
    });
    res.json(data);
  } catch (err) {
    console.error('[PISTE/JUDILIBRE]', err.message);
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

// GET /api/piste/judilibre/decision?id=...
router.get('/judilibre/decision', async (req, res) => {
  try {
    const data = await piste.judilibre.getDecision(req.query.id);
    res.json(data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

// GET /api/piste/judilibre/taxonomy?target=chamber
router.get('/judilibre/taxonomy', async (req, res) => {
  try {
    const data = await piste.judilibre.taxonomy(req.query.target);
    res.json(data);
  } catch (err) {
    res.status(err.response?.status || 500).json({ error: err.message });
  }
});

module.exports = router;
