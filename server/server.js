const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const path = require('path');

dotenv.config({ path: path.join(__dirname, '..', '.env') });
dotenv.config({ path: path.join(__dirname, '.env') });

const { pool, query, initDb } = require('./db');
const { registerSaspayRoutes } = require('./saspay');
const { renderOtpEmailHtml, renderCollabInviteEmailHtml, sendNzemboEmail } = require('./emails');
const r2Storage = require('./r2');

const app = express();
const PORT = process.env.PORT || 3000;
const SUNO_HOSTS = ['https://api.sunoapi.org/api/v1', 'https://apibox.erweima.ai/api/v1'];
const FILE_UPLOAD_BASE = 'https://sunoapiorg.redpandaai.co/api';

const DEFAULT_SUPABASE_URL = 'https://xmkdtbwurwtigkdjehhz.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inhta2R0Ynd1cnd0aWdrZGplaGh6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQzMzU2NTEsImV4cCI6MjEwOTkxMTY1MX0.Yt9RqMgyHgQIbqK7SHZRgaAgltjQELZtylqGc1kM--Y';
const DEFAULT_SUNO_API_KEY = '6114d500a8a51a212812c2d3832d5dc5';

const SUPABASE_JWK = {
  alg: 'ES256',
  crv: 'P-256',
  ext: true,
  key_ops: ['verify'],
  kid: '7f70364d-c1e6-4fe8-ac14-3a9236b8f69a',
  kty: 'EC',
  use: 'sig',
  x: 'mBcFr1j1f54Hkv_3Yi4rXALbIDQtyViyRA5FfV8An18',
  y: 'cXFX3c0dmoNGZe-v4Zsi08Y1s7yhaBs_R9gZJF5ecrA',
};

let SUPABASE_PUB_KEY = null;
try {
  SUPABASE_PUB_KEY = crypto.createPublicKey({ key: SUPABASE_JWK, format: 'jwk' });
} catch {}

function getSupabaseEnv() {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
  const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY).trim();
  return { url, anonKey };
}

function getEngineApiKey() {
  return (process.env.SUNO_API_KEY || process.env.SUNO_BEARER_TOKEN || process.env.ENGINE_BEARER_TOKEN || DEFAULT_SUNO_API_KEY).trim();
}

app.use(cors());
app.use(express.json({
  limit: '30mb',
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
}));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));

let dbInitPromise = null;
function ensureDbReady() {
  if (!dbInitPromise) {
    dbInitPromise = initDb().catch((err) => {
      dbInitPromise = null;
      throw err;
    });
  }
  return dbInitPromise;
}

if (require.main === module) {
  ensureDbReady().catch((err) => {
    console.error('❌ [Startup DB Init Warning]:', err.message);
  });
}

// Vérification cryptographique d'un token Supabase JWT (signature ES256 JWK locale + fallback Supabase Auth API)
async function verifySupabaseJwt(authHeader) {
  const header = String(authHeader || '').trim();
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) return null;
  const token = match[1].trim();

  // 1. Vérification cryptographique locale instantanée de la signature ES256 (clé publique officielle JWK Supabase)
  try {
    const parts = token.split('.');
    if (parts.length === 3 && SUPABASE_PUB_KEY) {
      const [hB64, pB64, sB64] = parts;
      const hdr = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
      if (hdr && hdr.alg === 'ES256') {
        const sigValid = crypto.verify(
          'sha256',
          Buffer.from(`${hB64}.${pB64}`),
          { key: SUPABASE_PUB_KEY, dsaEncoding: 'ieee-p1363' },
          Buffer.from(sB64, 'base64url')
        );
        const notExpired = !payload.exp || (Number(payload.exp) * 1000 > Date.now() - 30000);
        if (sigValid && notExpired && payload.sub && payload.email) {
          return {
            id: payload.sub,
            email: payload.email,
            user_metadata: payload.user_metadata || {},
            app_metadata: payload.app_metadata || {},
            created_at: payload.iat ? new Date(Number(payload.iat) * 1000).toISOString() : undefined,
            accessToken: token,
          };
        }
      }
    }
  } catch {}

  // 2. Fallback réseau vers Supabase Auth /auth/v1/user
  const { url, anonKey } = getSupabaseEnv();
  if (!url || !anonKey) return null;

  try {
    const resp = await fetch(`${url}/auth/v1/user`, {
      headers: {
        apikey: anonKey,
        Authorization: `Bearer ${token}`,
      },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4500) : undefined,
    });
    if (!resp.ok) return null;
    const user = await resp.json().catch(() => null);
    if (!user || !user.id || !user.email) return null;
    return { ...user, accessToken: token };
  } catch {
    return null;
  }
}

const ROLE_DEFAULT_PERMISSIONS = {
  super_admin: { overview: true, users: true, finances: true, promos: true, songs: true, messages: true, affiliation: true, traffic: true, team: true },
  admin: { overview: true, users: true, finances: true, promos: true, songs: true, messages: true, affiliation: true, traffic: true, team: true },
  finance: { overview: true, users: false, finances: true, promos: true, songs: false, messages: false, affiliation: true, traffic: false, team: false },
  moderator: { overview: true, users: true, finances: false, promos: false, songs: true, messages: true, affiliation: false, traffic: true, team: false },
  support: { overview: true, users: true, finances: false, promos: false, songs: true, messages: true, affiliation: true, traffic: false, team: false },
  collaborator: { overview: true, users: true, finances: false, promos: false, songs: true, messages: true, affiliation: false, traffic: true, team: false },
};

function requireAdminAuth(requiredPerm = null) {
  return async (req, res, next) => {
    try {
      await ensureDbReady();
      const sbUser = await verifySupabaseJwt(req.headers.authorization);
      if (!sbUser) {
        return res.status(401).json({ success: false, error: 'Authentification requise.' });
      }
      const resCol = await query(
        `SELECT * FROM admin_collaborators WHERE LOWER(email) = LOWER($1) LIMIT 1`,
        [sbUser.email]
      );
      if (!resCol.rows || resCol.rows.length === 0) {
        return res.status(403).json({ success: false, error: 'Accès refusé : compte non autorisé dans l\'administration.' });
      }
      const collab = resCol.rows[0];
      if (collab.status === 'revoked') {
        return res.status(403).json({ success: false, error: 'Accès révoqué par l\'administrateur principal.' });
      }
      if (collab.status === 'invited' || !collab.supabase_user_id) {
        await query(
          `UPDATE admin_collaborators SET status = 'active', supabase_user_id = $2, updated_at = NOW() WHERE id = $1`,
          [collab.id, sbUser.id]
        );
        collab.status = 'active';
        collab.supabase_user_id = sbUser.id;
      }

      const perms = (collab.permissions && typeof collab.permissions === 'object')
        ? collab.permissions
        : (ROLE_DEFAULT_PERMISSIONS[collab.role] || ROLE_DEFAULT_PERMISSIONS.collaborator);

      if (requiredPerm && collab.role !== 'super_admin' && !perms[requiredPerm]) {
        return res.status(403).json({ success: false, error: `Permission « ${requiredPerm} » requise.` });
      }

      req.adminUser = {
        id: collab.id,
        supabaseUserId: sbUser.id,
        email: sbUser.email,
        name: collab.name || sbUser.user_metadata?.full_name || sbUser.user_metadata?.name || sbUser.email.split('@')[0],
        role: collab.role,
        permissions: collab.role === 'super_admin' ? ROLE_DEFAULT_PERMISSIONS.super_admin : perms,
        accessToken: sbUser.accessToken,
      };
      next();
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  };
}

// Journalisation automatique des incidents techniques uniquement pour le panneau d'administration
async function logAdminIncidentToDb({ severity = 'error', source = 'backend', title = 'Incident technique', message = '', details = {}, userId = '', userEmail = '', pageUrl = '' }) {
  try {
    const cleanMsg = String(message || title || '').trim().slice(0, 2000);
    if (!cleanMsg) return null;
    await ensureDbReady();
    // Éviter le spam de doublons identiques en moins de 15 secondes
    const dup = await query(
      `SELECT id FROM admin_incidents WHERE message = $1 AND source = $2 AND created_at > NOW() - INTERVAL '15 seconds' LIMIT 1`,
      [cleanMsg, String(source || 'app').slice(0, 120)]
    ).catch(() => ({ rows: [] }));
    if (dup.rows && dup.rows.length > 0) return dup.rows[0].id;

    const id = `inc_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    await query(
      `INSERT INTO admin_incidents (id, severity, source, title, message, details, user_id, user_email, page_url, resolved)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, FALSE)`,
      [
        id,
        String(severity || 'error').slice(0, 30),
        String(source || 'app.nzembo.net').slice(0, 120),
        String(title || 'Incident Nzembo').slice(0, 250),
        cleanMsg,
        JSON.stringify(details && typeof details === 'object' ? details : {}),
        String(userId || '').slice(0, 120),
        String(userEmail || '').slice(0, 180),
        String(pageUrl || '').slice(0, 500),
      ]
    );
    return id;
  } catch {
    return null;
  }
}

// ======================= PROXY MOTEUR AUDIO UNIVERSEL (/api/engine/*) =======================
function registerEngineProxyRoutes(targetApp) {
  // Vérification santé moteur
  targetApp.get('/api/engine/health', async (_req, res) => {
    const key = getEngineApiKey();
    if (!key) {
      return res.status(500).json({ success: false, connected: false, error: 'Clé moteur non configurée sur le serveur.' });
    }
    for (const host of SUNO_HOSTS) {
      try {
        const r = await fetch(`${host}/generate/credit`, {
          headers: { Authorization: `Bearer ${key}` },
        });
        const data = await r.json().catch(() => ({}));
        if (r.ok && data && data.code === 200) {
          return res.json({ success: true, connected: true, credits: data.data });
        }
      } catch {}
    }
    return res.status(502).json({ success: false, connected: false, error: 'Moteur musical temporairement injoignable.' });
  });

  // Upload fichier audio Base64 sans CORS client ni exposition du token
  targetApp.post('/api/engine/upload-base64', async (req, res) => {
    try {
      const key = getEngineApiKey();
      if (!key) return res.status(500).json({ success: false, error: 'Clé moteur absente côté serveur.' });
      const { base64Data, uploadPath = 'nzembo/audio', fileName = `audio_${Date.now()}.mp3` } = req.body || {};
      if (!base64Data) return res.status(400).json({ success: false, error: 'base64Data requis.' });

      const r = await fetch(`${FILE_UPLOAD_BASE}/file-base64-upload`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ base64Data, uploadPath, fileName }),
      });
      const json = await r.json().catch(() => ({}));
      return res.status(r.status).json(json);
    } catch (err) {
      return res.status(502).json({ success: false, error: err.message });
    }
  });

  // Proxy universel vers tous les endpoints Suno (/generate, /upload-cover, /add-vocals, /add-instrumental, /lyrics, /vocal-removal, /mp4, /wav, /suno/cover, /voice/*)
  targetApp.all('/api/engine/*', async (req, res) => {
    const key = getEngineApiKey();
    if (!key) {
      return res.status(500).json({ code: 500, success: false, msg: 'Moteur audio non configuré côté serveur.' });
    }
    const subPath = String(req.originalUrl || req.url).replace(/^\/api\/engine/, '') || '/';
    const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
    const method = req.method.toUpperCase();

    let lastStatus = 502;
    let lastPayload = { code: 502, msg: 'Service moteur indisponible.' };

    for (const host of SUNO_HOSTS) {
      try {
        const fetchOpts = {
          method,
          headers: {
            Authorization: `Bearer ${key}`,
            Accept: 'application/json',
          },
        };
        if (method !== 'GET' && method !== 'HEAD') {
          fetchOpts.headers['Content-Type'] = 'application/json';
          fetchOpts.body = JSON.stringify(req.body || {});
        }
        const upstream = await fetch(`${host}${cleanSub}`, fetchOpts);
        const text = await upstream.text();
        let parsed = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { msg: text }; }
        lastStatus = upstream.status;
        lastPayload = parsed;
        if (upstream.ok || upstream.status === 400 || upstream.status === 422 || upstream.status === 429) {
          return res.status(upstream.status).json(parsed);
        }
      } catch (err) {
        lastPayload = { code: 502, msg: err.message };
      }
    }
    await logAdminIncidentToDb({
      severity: 'error',
      source: 'suno-engine-proxy',
      title: `Erreur moteur audio (${lastStatus})`,
      message: (lastPayload && (lastPayload.msg || lastPayload.message || lastPayload.error)) || `HTTP ${lastStatus} sur ${cleanSub}`,
      details: { path: cleanSub, method, status: lastStatus }
    });
    return res.status(lastStatus).json(lastPayload);
  });
}

registerEngineProxyRoutes(app);

// ======================= STOCKAGE MÉDIAS CLOUDFLARE R2 (CÔTÉ SERVEUR UNIQUEMENT) =======================
function sanitizePersistableMediaUrl(rawUrl, { allowSvgDataUri = false } = {}) {
  const val = String(rawUrl || '').trim();
  if (!val) return '';
  if (/^blob:/i.test(val)) return '';
  if (/^data:/i.test(val)) {
    if (allowSvgDataUri && /^data:image\/svg\+xml/i.test(val)) return val;
    return '';
  }
  return val;
}

function buildSupabaseOrFilter(candidateIds = []) {
  const cleanIds = Array.from(new Set(
    (Array.isArray(candidateIds) ? candidateIds : [candidateIds])
      .map(x => String(x || '').trim())
      .filter(x => x && !/[(),\s]/.test(x))
  ));
  if (cleanIds.length === 0) return '';
  const parts = [];
  for (const cid of cleanIds) {
    parts.push(`id.eq.${cid}`, `task_id.eq.${cid}`);
  }
  return `(${parts.join(',')})`;
}

async function collectSupabaseCreationMediaUrls(candidateIds, authHeader = '') {
  const urls = [];
  const ownerIds = new Set();
  const matchedIds = new Set();
  try {
    const { url: sbUrl, anonKey } = getSupabaseEnv();
    const orFilter = buildSupabaseOrFilter(candidateIds);
    if (!sbUrl || !anonKey || !orFilter) return { urls, ownerUserId: '', ownerIds: [], matchedIds: [] };
    const bearer = (authHeader && /^Bearer\s+/i.test(authHeader)) ? authHeader : `Bearer ${anonKey}`;
    const res = await fetch(
      `${sbUrl}/rest/v1/creations?select=id,task_id,user_id,audio_url,audio_url_2,video_url,vocal_url,instrumental_url,cover_url,album_cover,metadata&or=${encodeURIComponent(orFilter)}&limit=20`,
      { headers: { apikey: anonKey, Authorization: bearer } }
    );
    if (res.ok) {
      const rows = await res.json().catch(() => []);
      if (Array.isArray(rows)) {
        for (const r of rows) {
          if (!r) continue;
          if (r.id) matchedIds.add(String(r.id));
          if (r.task_id) matchedIds.add(String(r.task_id));
          if (r.user_id) ownerIds.add(String(r.user_id).trim());
          urls.push(...r2Storage.extractMediaUrlsFromRecord(r));
        }
      }
    }
  } catch {}
  const ownerList = Array.from(ownerIds);
  return {
    urls: Array.from(new Set(urls)),
    ownerUserId: ownerList[0] || '',
    ownerIds: ownerList,
    matchedIds: Array.from(matchedIds),
  };
}

async function deleteSupabaseCreationsRows(candidateIds, authHeader = '', expectedUserId = '') {
  try {
    const { url: sbUrl, anonKey } = getSupabaseEnv();
    const orFilter = buildSupabaseOrFilter(candidateIds);
    if (!sbUrl || !anonKey || !orFilter || !authHeader || !/^Bearer\s+/i.test(authHeader)) {
      return { attempted: false, deleted: false };
    }
    const userFilter = expectedUserId && /^[0-9a-f-]{36}$/i.test(expectedUserId)
      ? `&user_id=eq.${encodeURIComponent(expectedUserId)}`
      : '';
    const res = await fetch(
      `${sbUrl}/rest/v1/creations?or=${encodeURIComponent(orFilter)}${userFilter}`,
      {
        method: 'DELETE',
        headers: {
          apikey: anonKey,
          Authorization: authHeader,
          Prefer: 'return=representation',
        },
      }
    );
    const body = await res.json().catch(() => []);
    return {
      attempted: true,
      deleted: res.ok,
      count: Array.isArray(body) ? body.length : 0,
      status: res.status,
    };
  } catch (err) {
    return { attempted: true, deleted: false, error: err.message };
  }
}

async function unpublishSupabaseCreationMetadata(candidateIds, authHeader = '', expectedUserId = '') {
  try {
    const { url: sbUrl, anonKey } = getSupabaseEnv();
    const orFilter = buildSupabaseOrFilter(candidateIds);
    if (!sbUrl || !anonKey || !orFilter || !authHeader || !/^Bearer\s+/i.test(authHeader)) {
      return { attempted: false, updated: false };
    }
    const userFilter = expectedUserId && /^[0-9a-f-]{36}$/i.test(expectedUserId)
      ? `&user_id=eq.${encodeURIComponent(expectedUserId)}`
      : '';
    const selRes = await fetch(
      `${sbUrl}/rest/v1/creations?select=id,user_id,metadata&or=${encodeURIComponent(orFilter)}${userFilter}&limit=10`,
      { headers: { apikey: anonKey, Authorization: authHeader } }
    );
    if (!selRes.ok) return { attempted: true, updated: false, status: selRes.status };
    const rows = await selRes.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) return { attempted: true, updated: false, count: 0 };

    let updatedCount = 0;
    for (const row of rows) {
      if (expectedUserId && row.user_id && String(row.user_id) !== String(expectedUserId)) continue;
      const curMeta = (row.metadata && typeof row.metadata === 'object') ? { ...row.metadata } : {};
      curMeta.isPublic = false;
      curMeta.publishedToExplorer = false;
      delete curMeta.explorerPostId;
      const patchRes = await fetch(
        `${sbUrl}/rest/v1/creations?id=eq.${encodeURIComponent(row.id)}${userFilter}`,
        {
          method: 'PATCH',
          headers: {
            apikey: anonKey,
            Authorization: authHeader,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ metadata: curMeta }),
        }
      );
      if (patchRes.ok) updatedCount++;
    }
    return { attempted: true, updated: updatedCount > 0, count: updatedCount };
  } catch (err) {
    return { attempted: true, updated: false, error: err.message };
  }
}

async function purgeCreationMediaFromR2(creationIds, { extraMediaUrls = [], reqUserId = '', authHeader = '', preCollectedUrls = [], preCollectedOwners = [] } = {}) {
  const idList = Array.from(new Set(
    (Array.isArray(creationIds) ? creationIds : [creationIds])
      .map(x => String(x || '').trim())
      .filter(Boolean)
  ));
  if (idList.length === 0 || !r2Storage.isR2Configured()) {
    return { deletedKeys: [], errors: [] };
  }
  const collected = Array.isArray(preCollectedUrls) ? [...preCollectedUrls] : [];
  const ownerIds = new Set(Array.isArray(preCollectedOwners) ? preCollectedOwners.filter(Boolean) : []);
  if (reqUserId) ownerIds.add(String(reqUserId).trim());

  try {
    const sRes = await query(
      `SELECT id, user_id, task_id, audio_url, audio_url_2, video_url, vocal_url, instrumental_url, cover_url, album_cover, metadata
       FROM songs WHERE id = ANY($1::text[]) OR task_id = ANY($1::text[])`,
      [idList]
    );
    for (const row of (sRes.rows || [])) {
      if (row.user_id) ownerIds.add(String(row.user_id).trim());
      collected.push(...r2Storage.extractMediaUrlsFromRecord(row));
    }
  } catch {}

  try {
    const eRes = await query(
      `SELECT id, original_song_id, user_id, audio_url, video_url, cover_url
       FROM explorer_posts WHERE id = ANY($1::text[]) OR original_song_id = ANY($1::text[])`,
      [idList]
    );
    for (const row of (eRes.rows || [])) {
      if (row.user_id) ownerIds.add(String(row.user_id).trim());
      collected.push(...r2Storage.extractMediaUrlsFromRecord(row));
    }
  } catch {}

  const sbData = await collectSupabaseCreationMediaUrls(idList, authHeader);
  for (const oid of (sbData.ownerIds || [])) ownerIds.add(oid);
  collected.push(...sbData.urls);

  // Accepter les URLs R2 complémentaires fournies lors de la suppression si elles appartiennent au propriétaire, au dossier anonyme d'upload ou à l'identifiant supprimé
  if (Array.isArray(extraMediaUrls) && extraMediaUrls.length > 0) {
    const safeIdTokens = idList.map(x => x.replace(/[^a-zA-Z0-9._-]+/g, '_')).filter(Boolean);
    for (const candidate of extraMediaUrls) {
      const key = r2Storage.extractR2KeyFromUrl(candidate);
      if (!key) continue;
      const parts = key.split('/');
      const keyOwner = parts[1] || '';
      const matchesOwner = ownerIds.size > 0 && Array.from(ownerIds).some(uid => {
        const safeUid = uid.replace(/[^a-zA-Z0-9._-]+/g, '_');
        return safeUid && keyOwner === safeUid;
      });
      const matchesAnonymous = keyOwner === 'anonymous';
      const matchesTrack = safeIdTokens.some(tok => key.includes(tok));
      if (matchesOwner || matchesAnonymous || matchesTrack) {
        collected.push(candidate);
      }
    }
  }

  // Sécurité anti-suppression d'une pochette partagée encore référencée par un autre morceau du même utilisateur
  const uniqueUrls = Array.from(new Set(collected.filter(Boolean)));
  const finalUrlsToDelete = [];
  for (const urlCandidate of uniqueUrls) {
    const key = r2Storage.extractR2KeyFromUrl(urlCandidate);
    if (!key) continue;
    if (/^covers\//i.test(key)) {
      try {
        const refCheck = await query(
          `SELECT 1 FROM songs
           WHERE NOT (id = ANY($1::text[]) OR task_id = ANY($1::text[]))
             AND (cover_url = $2 OR album_cover = $2)
           LIMIT 1`,
          [idList, urlCandidate]
        );
        if (refCheck.rows && refCheck.rows.length > 0) {
          continue;
        }
      } catch {}
    }
    finalUrlsToDelete.push(urlCandidate);
  }

  return await r2Storage.deleteR2MediaUrls(finalUrlsToDelete);
}

function registerR2StorageRoutes(targetApp) {
  targetApp.get('/api/storage/status', (_req, res) => {
    const cfg = r2Storage.getR2Config();
    return res.json({
      success: true,
      provider: 'cloudflare-r2',
      configured: cfg.configured,
      bucket: cfg.bucketName,
      publicUrl: cfg.publicUrl,
    });
  });

  // 1. Génération d'URL présignée PUT (sécurisée côté serveur, idéale pour fichiers lourds > 4 Mo)
  targetApp.post('/api/storage/presign', async (req, res) => {
    try {
      if (!r2Storage.isR2Configured()) {
        return res.status(503).json({ success: false, error: 'Stockage Cloudflare R2 non configuré.' });
      }
      const { category = 'audio', userId = 'anonymous', trackId = '', fileName = '', contentType = '' } = req.body || {};
      const signed = await r2Storage.createPresignedUploadUrl({
        category,
        userId,
        trackId,
        fileName,
        contentType,
        expiresIn: 300,
      });
      return res.json(signed);
    } catch (err) {
      await logAdminIncidentToDb({ severity: 'error', source: 'r2-presign', title: 'Erreur URL présignée R2', message: err.message }).catch(() => {});
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 2. Upload direct côté serveur (base64 / Data URL -> PutObject R2)
  targetApp.post('/api/storage/upload', async (req, res) => {
    try {
      if (!r2Storage.isR2Configured()) {
        return res.status(503).json({ success: false, error: 'Stockage Cloudflare R2 non configuré.' });
      }
      const { base64Data, dataUrl, category = 'audio', userId = 'anonymous', trackId = '', fileName = '', contentType = '' } = req.body || {};
      const payload = base64Data || dataUrl || '';
      if (!payload) {
        return res.status(400).json({ success: false, error: 'base64Data ou dataUrl requis.' });
      }
      const uploaded = await r2Storage.uploadBase64ToR2({
        base64Data: payload,
        category,
        userId,
        trackId,
        fileName,
        contentType,
      });
      return res.json(uploaded);
    } catch (err) {
      await logAdminIncidentToDb({ severity: 'error', source: 'r2-upload', title: 'Erreur upload R2', message: err.message }).catch(() => {});
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 3. Miroir serveur d'un fichier audio/vidéo/pochette généré par l'IA directement dans Cloudflare R2
  targetApp.post('/api/storage/mirror', async (req, res) => {
    try {
      if (!r2Storage.isR2Configured()) {
        return res.status(503).json({ success: false, error: 'Stockage Cloudflare R2 non configuré.' });
      }
      const { sourceUrl, category = 'audio', userId = 'anonymous', trackId = '', fileName = '' } = req.body || {};
      if (!sourceUrl) {
        return res.status(400).json({ success: false, error: 'sourceUrl requis.' });
      }
      const mirrored = await r2Storage.mirrorRemoteUrlToR2({
        sourceUrl,
        category,
        userId,
        trackId,
        fileName,
      });
      return res.json(mirrored);
    } catch (err) {
      await logAdminIncidentToDb({ severity: 'error', source: 'r2-mirror', title: 'Erreur miroir média R2', message: err.message }).catch(() => {});
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // 4. Nettoyage immédiat d'un fichier orphelin/partiel sur Cloudflare R2 après échec d'upload ou de pipeline
  targetApp.post('/api/storage/delete', async (req, res) => {
    try {
      if (!r2Storage.isR2Configured()) {
        return res.json({ success: true, deletedKeys: [] });
      }
      const sbUser = await verifySupabaseJwt(req.headers.authorization);
      const reqUserId = String((sbUser && sbUser.id) || req.body?.userId || '').trim();
      if (!reqUserId) {
        return res.status(401).json({ success: false, error: 'Utilisateur requis.' });
      }
      const safeUid = reqUserId.replace(/[^a-zA-Z0-9._-]+/g, '_');
      const rawUrls = Array.isArray(req.body?.urls) ? req.body.urls : (req.body?.url ? [req.body.url] : []);
      const rawKeys = Array.isArray(req.body?.keys) ? req.body.keys : (req.body?.key ? [req.body.key] : []);
      const candidateKeys = [
        ...rawKeys.map(k => String(k || '').replace(/^\/+/, '').trim()),
        ...rawUrls.map(u => r2Storage.extractR2KeyFromUrl(u)).filter(Boolean),
      ];
      const allowedKeys = candidateKeys.filter(k => {
        if (!k || k.includes('..')) return false;
        const parts = k.split('/');
        return parts.length >= 3 && (parts[1] === safeUid || parts[1] === 'anonymous');
      });
      if (allowedKeys.length === 0) {
        return res.json({ success: true, deletedKeys: [] });
      }
      const result = await r2Storage.deleteR2ObjectsByKeys(allowedKeys);
      return res.json({ success: true, deletedKeys: result.deletedKeys || [], errors: result.errors || [] });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
}

registerR2StorageRoutes(app);

// ======================= ROUTES EXISTANTES COMPATIBILITÉ =======================
app.get('/api/health', async (_req, res) => {
  try {
    await ensureDbReady();
    const dbCheck = await query('SELECT NOW() AS time');
    return res.json({ status: 'ok', database: 'connected', engine: Boolean(getEngineApiKey()), storage: r2Storage.isR2Configured() ? 'cloudflare-r2' : 'fallback', time: dbCheck.rows[0].time });
  } catch (err) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

// Authentification / Synchronisation utilisateur vers Neon PostgreSQL (solde initial STRICTEMENT = 0)
app.post('/api/auth/login', async (req, res) => {
  try {
    await ensureDbReady();
    const { id, name, email, country, referral_code, referred_by } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email requis' });
    const normEmail = String(email).trim().toLowerCase();

    const existing = await query('SELECT * FROM users WHERE LOWER(email) = LOWER($1)', [normEmail]);
    if (existing.rows.length > 0) {
      return res.json({ user: existing.rows[0] });
    }

    const userId = id || 'usr_' + Date.now();
    const refCode = referral_code || 'NZ-' + Math.floor(10000 + Math.random() * 90000);
    const result = await query(
      `INSERT INTO users (id, name, email, credits, country, referral_code, referred_by)
       VALUES ($1, $2, $3, 0, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email
       RETURNING *`,
      [userId, name || normEmail.split('@')[0], normEmail, country || 'RD Congo', refCode, referred_by || null]
    );
    return res.json({ user: result.rows[0] });
  } catch (err) {
    console.error('Login sync error:', err);
    return res.status(500).json({ error: 'Erreur serveur base de données' });
  }
});

// Synchronisation utilisateur authentifié (Supabase -> Neon) avec protection solde 0 à l'inscription
app.post('/api/users/sync', async (req, res) => {
  try {
    await ensureDbReady();
    const sbUser = await verifySupabaseJwt(req.headers.authorization);
    const body = req.body || {};
    const uid = sbUser ? sbUser.id : String(body.id || '').trim();
    const email = (sbUser ? sbUser.email : String(body.email || '')).trim().toLowerCase();
    if (!uid || !email) {
      return res.status(400).json({ success: false, error: 'id et email requis.' });
    }

    const isNewSignup = Boolean(body.isNewSignup);
    const name = String(body.name || sbUser?.user_metadata?.full_name || sbUser?.user_metadata?.name || email.split('@')[0]).trim();
    let refCode = String(body.referral_code || sbUser?.user_metadata?.referral_code || '').trim().toUpperCase();
    if (!refCode || refCode === 'NZ-84920') {
      refCode = 'NZ-' + uid.replace(/-/g, '').slice(0, 8).toUpperCase();
    }
    const ensureUniqueRefCode = async (candidate, excludeUserId) => {
      let current = String(candidate || '').trim().toUpperCase();
      if (!current || current === 'NZ-84920') {
        current = 'NZ-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      }
      for (let attempt = 0; attempt < 6; attempt++) {
        const dup = await query(
          `SELECT id FROM users WHERE UPPER(referral_code) = UPPER($1) AND id <> $2 LIMIT 1`,
          [current, excludeUserId]
        );
        if (dup.rows.length === 0) return current;
        current = 'NZ-' + crypto.randomBytes(4).toString('hex').toUpperCase();
      }
      return 'NZ-' + crypto.randomBytes(5).toString('hex').toUpperCase();
    };
    refCode = await ensureUniqueRefCode(refCode, uid);

    let rawReferredBy = String(body.referred_by || body.referralCodeUsed || sbUser?.user_metadata?.referral_code_used || '').trim().toUpperCase();
    if (rawReferredBy && rawReferredBy === refCode) {
      rawReferredBy = '';
    }
    const referredBy = rawReferredBy || null;

    const existing = await query(`SELECT * FROM users WHERE id = $1 OR LOWER(email) = LOWER($2) LIMIT 1`, [uid, email]);
    let savedUser = null;
    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      const existingRef = (row.referral_code && row.referral_code !== 'NZ-84920')
        ? String(row.referral_code).trim().toUpperCase()
        : refCode;
      const upd = await query(
        `UPDATE users SET id = $1, name = COALESCE(NULLIF($2, ''), name), email = $3, referral_code = $5, referred_by = COALESCE(NULLIF(referred_by, ''), $6) WHERE id = $4 RETURNING *`,
        [uid, name, email, row.id, existingRef, referredBy]
      );
      savedUser = upd.rows[0];
    } else {
      // Nouvel enregistrement : TOUJOURS initialiser à 0 crédit. Pour un compte historique préexistant, préserver ses crédits connus (sauf défaut 3 jamais rechargé sur compte tout neuf).
      let initialCredits = 0;
      if (!isNewSignup && sbUser) {
        const createdAtMs = new Date(sbUser.created_at || 0).getTime();
        const accountAgeSec = (Date.now() - createdAtMs) / 1000;
        const cand = Math.max(0, Number(body.existingProfileCredits) || 0);
        if (accountAgeSec > 300 && cand > 0) {
          initialCredits = cand;
        }
      }

      const ins = await query(
        `INSERT INTO users (id, name, email, credits, country, referral_code, referred_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           email = EXCLUDED.email,
           name = EXCLUDED.name,
           referral_code = COALESCE(NULLIF(users.referral_code, ''), EXCLUDED.referral_code),
           referred_by = COALESCE(NULLIF(users.referred_by, ''), EXCLUDED.referred_by)
         RETURNING *`,
        [uid, name, email, initialCredits, body.country || 'RD Congo', refCode, referredBy]
      );
      savedUser = ins.rows[0];
    }

    const effectiveRefCode = String((savedUser && savedUser.referral_code) || refCode || '').trim().toUpperCase();
    let friendsInvited = 0;
    if (effectiveRefCode) {
      const refCnt = await query(
        `SELECT COUNT(*)::int AS cnt FROM users WHERE (UPPER(referred_by) = UPPER($1) OR referred_by = $2) AND id <> $2`,
        [effectiveRefCode, uid]
      ).catch(() => ({ rows: [{ cnt: 0 }] }));
      friendsInvited = (refCnt.rows[0] && Number(refCnt.rows[0].cnt)) || 0;
    }
    const referralCredits = Math.max(0, Number(savedUser && savedUser.referral_credits) || 0);

    return res.json({
      success: true,
      user: savedUser,
      credits: Number(savedUser && savedUser.credits) || 0,
      referred_by: (savedUser && savedUser.referred_by) || null,
      referralStats: {
        friendsInvited,
        creditsEarned: referralCredits,
        cashEarnedUSD: +(referralCredits * 0.25).toFixed(2)
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Déduction atomique de crédits en base de données (bloque si solde insuffisant)
app.post('/api/credits/deduct', async (req, res) => {
  try {
    await ensureDbReady();
    const sbUser = await verifySupabaseJwt(req.headers.authorization);
    const body = req.body || {};
    const uid = sbUser ? sbUser.id : String(body.userId || '').trim();
    const email = (sbUser ? sbUser.email : String(body.email || '')).trim().toLowerCase();
    const cost = Math.max(0, parseInt(body.amount, 10) || 1);
    const reason = String(body.reason || 'Action studio').slice(0, 140);

    if (!uid && !email) {
      return res.status(401).json({ success: false, error: 'Utilisateur requis.' });
    }
    if (cost === 0) {
      const uRes = await query(`SELECT credits FROM users WHERE id = $1 OR LOWER(email) = LOWER($2) LIMIT 1`, [uid, email]);
      return res.json({ success: true, credits: uRes.rows[0] ? Number(uRes.rows[0].credits) : 0 });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let uRes = await client.query(
        `SELECT id, credits FROM users WHERE id = $1 OR LOWER(email) = LOWER($2) LIMIT 1 FOR UPDATE`,
        [uid, email]
      );
      if (uRes.rows.length === 0) {
        const seedBal = (!sbUser || (Date.now() - new Date(sbUser.created_at || 0).getTime()) > 300000)
          ? Math.max(0, Number(body.fallbackCredits) || 0)
          : 0;
        const ins = await client.query(
          `INSERT INTO users (id, name, email, credits) VALUES ($1, $2, $3, $4) RETURNING id, credits`,
          [uid || ('usr_' + Date.now()), body.name || 'Créateur Nzembo', email || `${uid}@users.nzembo.local`, seedBal]
        );
        uRes = ins;
      }

      const row = uRes.rows[0];
      const current = Math.max(0, Number(row.credits) || 0);
      if (current < cost) {
        await client.query('ROLLBACK');
        return res.status(402).json({
          success: false,
          insufficient: true,
          credits: current,
          required: cost,
          error: `Solde insuffisant (${current} disponible, ${cost} requis).`,
        });
      }

      const upd = await client.query(
        `UPDATE users SET credits = credits - $1 WHERE id = $2 RETURNING credits`,
        [cost, row.id]
      );
      const nextCredits = Math.max(0, Number(upd.rows[0].credits) || 0);

      // Synchroniser aussi le solde Supabase profiles côté serveur avec le token utilisateur si disponible
      if (sbUser && sbUser.accessToken) {
        const { url, anonKey } = getSupabaseEnv();
        fetch(`${url}/rest/v1/profiles?id=eq.${encodeURIComponent(sbUser.id)}`, {
          method: 'PATCH',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${sbUser.accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ credits: nextCredits }),
        }).catch(() => {});
      }

      await client.query('COMMIT');
      return res.json({ success: true, credits: nextCredits, deducted: cost, reason });
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Enregistrement création dans Neon PostgreSQL (refuse les médias blob:/base64 d'uploads échoués)
app.post('/api/songs', async (req, res) => {
  try {
    await ensureDbReady();
    const s = req.body || {};
    if (!s.id && !s.taskId) return res.status(400).json({ success: false, error: 'id ou taskId requis.' });
    const rowId = String(s.id || s.taskId).trim();
    const statusLower = String(s.status || 'processing').trim().toLowerCase();

    // Ne jamais conserver une entrée échouée / inutilisable en base de données
    if (statusLower === 'failed' || statusLower === 'echoue') {
      const taskIdVal = String(s.taskId || s.task_id || rowId).trim();
      await query('DELETE FROM songs WHERE id = $1 OR task_id = $1 OR id = $2 OR task_id = $2', [rowId, taskIdVal]);
      return res.json({ success: true, id: rowId, skippedFailed: true });
    }

    const audioUrl = sanitizePersistableMediaUrl(s.audioUrl || s.audio_url || '');
    const audioUrl2 = sanitizePersistableMediaUrl(s.audioUrl2 || s.audio_url_2 || '');
    const videoUrl = sanitizePersistableMediaUrl(s.videoUrl || s.video_url || '');
    const vocalUrl = sanitizePersistableMediaUrl(s.vocalUrl || s.vocal_url || '');
    const instrumentalUrl = sanitizePersistableMediaUrl(s.instrumentalUrl || s.instrumental_url || '');
    const coverVal = sanitizePersistableMediaUrl(s.albumCover || s.coverUrl || s.cover_url || s.album_cover || '', { allowSvgDataUri: true });
    const toolCat = String(s.toolCategory || s.tool_category || 'generation').trim().toLowerCase();

    // Pour une création terminée de type cover_art sans média distant valide, ne pas enregistrer
    if ((statusLower === 'termine' || statusLower === 'completed') && toolCat === 'cover_art' && !/^https?:\/\//i.test(coverVal)) {
      return res.status(422).json({ success: false, error: 'Téléversement de la pochette incomplet : entrée non enregistrée.' });
    }

    const cleanMeta = (s.metadata && typeof s.metadata === 'object') ? { ...s.metadata } : {};
    if (cleanMeta.customCoverUrl) {
      cleanMeta.customCoverUrl = sanitizePersistableMediaUrl(cleanMeta.customCoverUrl);
      if (!cleanMeta.customCoverUrl) cleanMeta.isCustomUploadedCover = false;
    }
    const metaJson = JSON.stringify(cleanMeta);

    await query(
      `INSERT INTO songs (id, user_id, title, style, occasion, recipient, lyrics, prompt, audio_url, audio_url_2, video_url, vocal_url, instrumental_url, cover_url, album_cover, task_id, audio_id, audio_id_2, tool_category, status, metadata, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21::jsonb, CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO UPDATE SET
         user_id = COALESCE(NULLIF(EXCLUDED.user_id, ''), songs.user_id),
         title = COALESCE(NULLIF(EXCLUDED.title, ''), songs.title),
         style = COALESCE(NULLIF(EXCLUDED.style, ''), songs.style),
         audio_url = COALESCE(NULLIF(EXCLUDED.audio_url, ''), songs.audio_url),
         audio_url_2 = COALESCE(NULLIF(EXCLUDED.audio_url_2, ''), songs.audio_url_2),
         video_url = COALESCE(NULLIF(EXCLUDED.video_url, ''), songs.video_url),
         vocal_url = COALESCE(NULLIF(EXCLUDED.vocal_url, ''), songs.vocal_url),
         instrumental_url = COALESCE(NULLIF(EXCLUDED.instrumental_url, ''), songs.instrumental_url),
         cover_url = COALESCE(NULLIF(EXCLUDED.cover_url, ''), songs.cover_url),
         album_cover = COALESCE(NULLIF(EXCLUDED.album_cover, ''), songs.album_cover),
         lyrics = COALESCE(NULLIF(EXCLUDED.lyrics, ''), songs.lyrics),
         prompt = COALESCE(NULLIF(EXCLUDED.prompt, ''), songs.prompt),
         task_id = COALESCE(NULLIF(EXCLUDED.task_id, ''), songs.task_id),
         audio_id = COALESCE(NULLIF(EXCLUDED.audio_id, ''), songs.audio_id),
         audio_id_2 = COALESCE(NULLIF(EXCLUDED.audio_id_2, ''), songs.audio_id_2),
         tool_category = COALESCE(NULLIF(EXCLUDED.tool_category, ''), songs.tool_category),
         status = COALESCE(NULLIF(EXCLUDED.status, ''), songs.status),
         metadata = COALESCE(songs.metadata, '{}'::jsonb) || COALESCE(EXCLUDED.metadata, '{}'::jsonb),
         updated_at = CURRENT_TIMESTAMP`,
      [
        rowId,
        String(s.userId || s.user_id || '').trim(),
        String(s.title || 'Création Nzembo').slice(0, 255),
        String(s.style || '').slice(0, 100),
        String(s.occasion || '').slice(0, 100),
        String(s.recipient || '').slice(0, 150),
        s.lyrics || '',
        s.prompt || '',
        audioUrl,
        audioUrl2,
        videoUrl,
        vocalUrl,
        instrumentalUrl,
        coverVal,
        coverVal,
        s.taskId || s.task_id || rowId,
        s.audioId || s.audio_id || '',
        s.audioId2 || s.audio_id_2 || '',
        toolCat || 'generation',
        s.status || 'processing',
        metaJson,
      ]
    );
    return res.json({ success: true, id: rowId });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Suppression définitive d'une création dans Supabase, Neon PostgreSQL, Explorer associé + fichiers médias Cloudflare R2
app.delete('/api/songs/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'id requis.' });

    const authHeader = req.headers.authorization || '';
    const sbUser = await verifySupabaseJwt(authHeader);
    const reqUserId = String((sbUser && sbUser.id) || req.body?.userId || req.query?.userId || '').trim();
    const extraMediaUrls = Array.isArray(req.body?.mediaUrls) ? req.body.mediaUrls : [];
    const relatedIds = Array.isArray(req.body?.relatedIds) ? req.body.relatedIds : [];
    const taskIdParam = String(req.body?.taskId || req.query?.taskId || '').trim();

    const candidateIdSet = new Set([id]);
    if (taskIdParam) candidateIdSet.add(taskIdParam);
    for (const rid of relatedIds) {
      if (rid && String(rid).trim()) candidateIdSet.add(String(rid).trim());
    }

    // Résoudre tous les IDs liés (id + task_id) et vérifier la propriété avant suppression
    const initialIds = Array.from(candidateIdSet);
    const neonMatch = await query(
      `SELECT id, user_id, task_id, audio_url, audio_url_2, video_url, vocal_url, instrumental_url, cover_url, album_cover, metadata
       FROM songs WHERE id = ANY($1::text[]) OR task_id = ANY($1::text[])`,
      [initialIds]
    );
    const preCollectedUrls = [];
    const preCollectedOwners = [];
    for (const row of (neonMatch.rows || [])) {
      if (sbUser && row.user_id && String(row.user_id) !== String(sbUser.id)) {
        return res.status(403).json({ success: false, error: 'Seul le propriétaire peut supprimer cette création.' });
      }
      if (row.id) candidateIdSet.add(String(row.id));
      if (row.task_id) candidateIdSet.add(String(row.task_id));
      if (row.user_id) preCollectedOwners.push(String(row.user_id));
      preCollectedUrls.push(...r2Storage.extractMediaUrlsFromRecord(row));
    }

    const sbPre = await collectSupabaseCreationMediaUrls(Array.from(candidateIdSet), authHeader);
    if (sbUser && sbPre.ownerIds.some(oid => oid && String(oid) !== String(sbUser.id))) {
      return res.status(403).json({ success: false, error: 'Seul le propriétaire peut supprimer cette création.' });
    }
    for (const mid of (sbPre.matchedIds || [])) candidateIdSet.add(mid);
    for (const oid of (sbPre.ownerIds || [])) preCollectedOwners.push(oid);
    preCollectedUrls.push(...(sbPre.urls || []));

    const allIds = Array.from(candidateIdSet);

    // 1. Supprimer les enregistrements en base (Neon songs + explorer_posts + Supabase creations)
    const delSongsRes = await query('DELETE FROM songs WHERE id = ANY($1::text[]) OR task_id = ANY($1::text[])', [allIds]);
    const delExpRes = await query('DELETE FROM explorer_posts WHERE id = ANY($1::text[]) OR original_song_id = ANY($1::text[])', [allIds]);
    const sbDelRes = await deleteSupabaseCreationsRows(allIds, authHeader, sbUser ? sbUser.id : reqUserId);

    // 2. Purger tous les fichiers médias associés (audio, vidéo, pochette, etc.) dans Cloudflare R2
    const r2Cleanup = await purgeCreationMediaFromR2(allIds, {
      extraMediaUrls,
      reqUserId,
      authHeader,
      preCollectedUrls,
      preCollectedOwners,
    }).catch((err) => ({ deletedKeys: [], errors: [err.message] }));

    return res.json({
      success: true,
      id,
      allIds,
      deletedNeonSongs: delSongsRes.rowCount || 0,
      deletedExplorerPosts: delExpRes.rowCount || 0,
      deletedSupabase: sbDelRes,
      deletedR2Keys: r2Cleanup.deletedKeys || [],
      r2Errors: r2Cleanup.errors || [],
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Statistiques réelles de parrainage d'un utilisateur (parrain / filleuls)
app.get('/api/users/:id/referrals', async (req, res) => {
  try {
    await ensureDbReady();
    const uid = String(req.params.id || '').trim();
    if (!uid) return res.status(400).json({ success: false, error: 'userId requis.' });
    const uRes = await query('SELECT id, referral_code, referred_by, referral_credits FROM users WHERE id = $1 LIMIT 1', [uid]);
    const userRow = uRes.rows[0] || null;
    const refCode = userRow && userRow.referral_code ? String(userRow.referral_code).trim().toUpperCase() : '';
    let referrals = [];
    if (refCode || uid) {
      const fRes = await query(
        `SELECT id, name, email, referred_by, created_at FROM users WHERE (UPPER(referred_by) = UPPER($1) OR referred_by = $2) AND id <> $2 ORDER BY created_at DESC LIMIT 100`,
        [refCode || '__NONE__', uid]
      );
      referrals = fRes.rows || [];
    }
    const referralCredits = Math.max(0, Number(userRow && userRow.referral_credits) || 0);
    return res.json({
      success: true,
      referralCode: refCode,
      referredBy: (userRow && userRow.referred_by) || null,
      friendsInvited: referrals.length,
      creditsEarned: referralCredits,
      cashEarnedUSD: +(referralCredits * 0.25).toFixed(2),
      referrals: referrals.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at }))
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Vérification légère d'un code d'invitation / parrainage (?ref=CODE ou /invite/CODE)
app.get('/api/referral/:code', async (req, res) => {
  try {
    await ensureDbReady();
    const code = String(req.params.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ valid: false });
    const r = await query('SELECT id, name, referral_code FROM users WHERE UPPER(referral_code) = UPPER($1) LIMIT 1', [code]);
    if (r.rows.length === 0) {
      return res.json({ valid: false, code });
    }
    return res.json({ valid: true, code: r.rows[0].referral_code, sponsorName: r.rows[0].name || 'Un ami' });
  } catch (err) {
    return res.status(500).json({ valid: false, error: err.message });
  }
});

// Consulter profil utilisateur & stats
app.get('/api/users/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const { id } = req.params;
    const uRes = await query('SELECT * FROM users WHERE id = $1', [id]);
    if (uRes.rows.length === 0) return res.status(404).json({ error: 'Utilisateur non trouvé' });
    const songsRes = await query('SELECT * FROM songs WHERE user_id = $1 ORDER BY created_at DESC', [id]);
    return res.json({ user: uRes.rows[0], songs: songsRes.rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Compatibilité génération musicale directe
app.post('/api/music/generate', async (req, res) => {
  try {
    await ensureDbReady();
    const apiKey = getEngineApiKey();
    const { userId, title, prompt, style, occasion, recipient, lyrics, isInstrumental } = req.body || {};

    if (!apiKey) {
      return res.status(500).json({ error: 'Clé moteur musical manquante dans .env' });
    }

    const payload = {
      customMode: true,
      style: style || 'Rumba Congolaise',
      instrumental: Boolean(isInstrumental),
      model: 'V6',
      prompt: lyrics || prompt,
      title: title || `Nzembo - ${recipient || occasion || 'Création'}`,
      callBackUrl: 'https://nzembo.net/api/webhook-noop',
    };

    let data = {};
    let upstreamOk = false;
    for (const host of SUNO_HOSTS) {
      try {
        const r = await fetch(`${host}/generate`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
        });
        data = await r.json().catch(() => ({}));
        if (r.ok && data.code === 200 && data.data && data.data.taskId) {
          upstreamOk = true;
          break;
        }
      } catch {}
    }

    if (!upstreamOk || !data.data || !data.data.taskId) {
      return res.status(400).json({ error: data.msg || 'Échec de génération musicale' });
    }

    const taskId = data.data.taskId;
    const songId = 'nz-' + Date.now();

    if (userId) {
      await query(
        `INSERT INTO songs (id, user_id, title, style, occasion, recipient, lyrics, task_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'processing')`,
        [songId, userId, title || 'Nouvelle Chanson', style, occasion, recipient, lyrics, taskId]
      ).catch(() => {});
    }

    return res.json({ success: true, taskId, songId, eta: 120 });
  } catch (err) {
    console.error('Generation Error:', err);
    return res.status(500).json({ error: 'Erreur interne lors de la création' });
  }
});

app.get('/api/music/status/:taskId', async (req, res) => {
  try {
    await ensureDbReady();
    const { taskId } = req.params;
    const apiKey = getEngineApiKey();

    let data = {};
    for (const host of SUNO_HOSTS) {
      try {
        const r = await fetch(`${host}/generate/record-info?taskId=${encodeURIComponent(taskId)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });
        data = await r.json().catch(() => ({}));
        if (data && data.data) break;
      } catch {}
    }

    if (!data || !data.data) {
      return res.json({ completed: false, status: 'IN_PROGRESS' });
    }

    const taskData = data.data;
    const status = taskData.status;

    if (status === 'SUCCESS' && taskData.response && taskData.response.sunoData) {
      const tracks = taskData.response.sunoData;
      const track1 = tracks[0] || {};
      const track2 = tracks[1] || {};
      const audioUrl1 = track1.audio_url || '';
      const audioUrl2 = track2.audio_url || null;
      const cover = track1.image_url || '';
      const cleanLyrics = track1.prompt || '';

      await query(
        `UPDATE songs SET audio_url = $1, cover_url = $2, status = 'completed', lyrics = COALESCE(NULLIF($3, ''), lyrics) WHERE task_id = $4`,
        [audioUrl1, cover, cleanLyrics, taskId]
      ).catch(() => {});

      return res.json({
        completed: true,
        status: 'COMPLETED',
        audioUrl: audioUrl1,
        audioUrl2,
        albumCover: cover,
        lyrics: cleanLyrics,
        duration: track1.duration || 180,
      });
    }

    if (status === 'GENERATE_AUDIO_FAILED' || status === 'CREATE_TASK_FAILED') {
      await query(`UPDATE songs SET status = 'failed' WHERE task_id = $1`, [taskId]).catch(() => {});
      return res.json({ completed: false, failed: true, error: taskData.errorMessage || 'Échec de génération' });
    }

    return res.json({ completed: false, status: status || 'IN_PROGRESS' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/songs/user/:userId', async (req, res) => {
  try {
    await ensureDbReady();
    const { userId } = req.params;
    if (!userId || userId === 'null' || userId === 'undefined') {
      return res.json({ songs: [] });
    }
    const r = await query(
      `SELECT *, COALESCE(NULLIF(cover_url, ''), album_cover) AS resolved_cover FROM songs WHERE user_id = $1 ORDER BY created_at DESC`,
      [userId]
    );
    const songs = (r.rows || []).map((row) => ({
      ...row,
      cover_url: row.resolved_cover || row.cover_url || row.album_cover || '',
      album_cover: row.resolved_cover || row.album_cover || row.cover_url || ''
    }));
    return res.json({ songs });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ======================= EXPLORER PUBLIC & PARTAGÉ ENTRE UTILISATEURS AUTHENTIFIÉS =======================
app.get('/api/explorer', async (_req, res) => {
  try {
    await ensureDbReady();
    const r = await query('SELECT * FROM explorer_posts ORDER BY created_at DESC LIMIT 200');
    const posts = (r.rows || []).map((row) => ({
      id: row.id,
      originalSongId: row.original_song_id || row.id,
      userId: row.user_id,
      artist: row.artist || 'Artiste Nzembo',
      title: row.title || 'Création Nzembo',
      style: row.style || '',
      styleKey: row.style_key || 'afrobeat',
      occasion: row.occasion || '',
      toolCategory: row.tool_category || (row.video_url && !row.audio_url ? 'video' : 'generation'),
      audioUrl: row.audio_url || '',
      videoUrl: row.video_url || '',
      albumCover: row.cover_url || '',
      likes: Math.max(0, Number(row.likes) || 0),
      listens: Math.max(1, Number(row.listens) || 1),
      createdAt: row.created_at,
    }));
    return res.json({ success: true, posts });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/explorer', async (req, res) => {
  try {
    await ensureDbReady();
    const p = req.body || {};
    const userId = String(p.userId || p.user_id || '').trim() || 'user';
    const title = String(p.title || '').trim();
    if (!title) {
      return res.status(400).json({ success: false, error: 'title requis pour publier sur Explorer.' });
    }
    const postId = String(p.id || ('exp_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex')));
    const origId = String(p.originalSongId || p.original_song_id || postId);

    const existing = await query(
      `SELECT * FROM explorer_posts WHERE id = $1 OR (original_song_id = $2 AND user_id = $3) LIMIT 1`,
      [postId, origId, userId]
    );
    if (existing.rows.length > 0) {
      return res.json({ success: true, alreadyPublished: true, id: existing.rows[0].id, post: existing.rows[0] });
    }

    const r = await query(
      `INSERT INTO explorer_posts (id, original_song_id, user_id, artist, title, style, style_key, occasion, tool_category, audio_url, video_url, cover_url, likes, listens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING *`,
      [
        postId,
        origId,
        userId,
        String(p.artist || 'Artiste Nzembo').slice(0, 150),
        title.slice(0, 255),
        String(p.style || '').slice(0, 100),
        String(p.styleKey || p.style_key || 'afrobeat').slice(0, 80),
        String(p.occasion || '').slice(0, 120),
        String(p.toolCategory || p.tool_category || (p.videoUrl ? 'video' : 'generation')).slice(0, 60),
        String(p.audioUrl || p.audio_url || ''),
        String(p.videoUrl || p.video_url || ''),
        String(p.albumCover || p.coverUrl || p.cover_url || ''),
        Math.max(0, parseInt(p.likes, 10) || 0),
        Math.max(1, parseInt(p.listens, 10) || 1),
      ]
    );
    return res.json({ success: true, post: r.rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Retrait d'une chanson d'Explorer UNIQUEMENT par son propriétaire (conserve la création dans "Mes créations" et sur Cloudflare R2)
app.delete('/api/explorer/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'Identifiant requis.' });

    const authHeader = req.headers.authorization || '';
    const sbUser = await verifySupabaseJwt(authHeader);
    if (!sbUser || !sbUser.id) {
      return res.status(401).json({ success: false, error: 'Authentification requise pour retirer une chanson d\'Explorer.' });
    }
    const callerUid = String(sbUser.id).trim();
    const originalSongIdParam = String(req.body?.originalSongId || req.query?.originalSongId || '').trim();

    const candidateIds = Array.from(new Set([id, originalSongIdParam].filter(Boolean)));
    const expRows = await query(
      'SELECT id, original_song_id, user_id FROM explorer_posts WHERE id = ANY($1::text[]) OR original_song_id = ANY($1::text[])',
      [candidateIds]
    );

    const allIds = new Set(candidateIds);
    for (const row of (expRows.rows || [])) {
      if (row.user_id && String(row.user_id).trim() !== callerUid) {
        return res.status(403).json({ success: false, error: 'Seul le propriétaire de cette chanson peut la retirer d\'Explorer.' });
      }
      if (row.id) allIds.add(String(row.id));
      if (row.original_song_id) allIds.add(String(row.original_song_id));
    }

    const finalIdList = Array.from(allIds);

    // Si aucun post trouvé dans explorer_posts, vérifier l'appartenance dans Supabase creations avant mise à jour
    if ((expRows.rows || []).length === 0) {
      const sbCheck = await collectSupabaseCreationMediaUrls(finalIdList, authHeader);
      if (sbCheck.ownerIds.some(oid => oid && String(oid).trim() !== callerUid)) {
        return res.status(403).json({ success: false, error: 'Seul le propriétaire de cette chanson peut la retirer d\'Explorer.' });
      }
    }

    // 1. Retirer uniquement de la table publique explorer_posts (pour ce propriétaire)
    const delRes = await query(
      'DELETE FROM explorer_posts WHERE (id = ANY($1::text[]) OR original_song_id = ANY($1::text[])) AND user_id = $2',
      [finalIdList, callerUid]
    );

    // 2. Mettre à jour isPublic = false dans songs et Supabase creations SANS supprimer la création ni aucun fichier R2
    await query(
      `UPDATE songs
       SET metadata = (COALESCE(metadata, '{}'::jsonb) - 'explorerPostId') || '{"isPublic":false,"publishedToExplorer":false}'::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE (id = ANY($1::text[]) OR task_id = ANY($1::text[])) AND user_id = $2`,
      [finalIdList, callerUid]
    ).catch(() => {});

    const sbUnpub = await unpublishSupabaseCreationMetadata(finalIdList, authHeader, callerUid);

    return res.json({
      success: true,
      id,
      removedFromExplorer: true,
      keptInCreations: true,
      deletedExplorerRows: delRes.rowCount || 0,
      supabaseUpdated: Boolean(sbUnpub && sbUnpub.updated),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/explorer/:id/like', async (req, res) => {
  try {
    await ensureDbReady();
    const delta = Number(req.body?.delta) === -1 ? -1 : 1;
    const r = await query(
      `UPDATE explorer_posts SET likes = GREATEST(0, COALESCE(likes, 0) + $2) WHERE id = $1 RETURNING likes`,
      [req.params.id, delta]
    );
    return res.json({ success: true, likes: r.rows[0] ? Number(r.rows[0].likes) : 0 });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/explorer/:id/listen', async (req, res) => {
  try {
    await ensureDbReady();
    const r = await query(
      `UPDATE explorer_posts SET listens = COALESCE(listens, 0) + 1 WHERE id = $1 RETURNING listens`,
      [req.params.id]
    );
    return res.json({ success: true, listens: r.rows[0] ? Number(r.rows[0].listens) : 1 });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ======================= ANALYTICS & NOTIFICATIONS INTERNES =======================
app.post('/api/analytics/visit', async (req, res) => {
  try {
    await ensureDbReady();
    const { sessionId, userId, referrerSource, deviceType, browser, country, path: visitPath } = req.body || {};
    const id = `vis_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await query(
      `INSERT INTO visit_events (id, session_id, user_id, referrer_source, device_type, browser, country, path)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        String(sessionId || id).slice(0, 120),
        userId ? String(userId).slice(0, 120) : null,
        String(referrerSource || 'direct').slice(0, 80),
        String(deviceType || 'desktop').slice(0, 60),
        String(browser || 'Navigateur').slice(0, 60),
        String(country || 'International').slice(0, 100),
        String(visitPath || '/').slice(0, 255),
      ]
    );
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ======================= PARTAGE DIRECT PUBLIC D'UNE CHANSON (/api/share/:id) =======================
app.get('/api/share/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const rawId = String(req.params.id || '').trim();
    if (!rawId) return res.status(400).json({ success: false, error: 'Identifiant requis.' });
    const preferExplorerOnly = req.query.src === 'explorer' || req.query.exp === '1';

    let songRow = null;
    if (!preferExplorerOnly) {
      const sRes = await query(
        `SELECT id, title, style, occasion, recipient, lyrics, audio_url, audio_url_2, video_url, vocal_url, instrumental_url, cover_url, album_cover, tool_category, metadata
         FROM songs WHERE id = $1 OR task_id = $1 LIMIT 1`,
        [rawId]
      );
      if (sRes.rows && sRes.rows.length > 0) songRow = sRes.rows[0];
    }

    const expRes = await query(
      `SELECT id, original_song_id, artist, title, style, occasion, tool_category, audio_url, video_url, cover_url, likes, listens
       FROM explorer_posts WHERE id = $1 OR original_song_id = $1 LIMIT 1`,
      [rawId]
    );
    const expRow = (expRes.rows && expRes.rows.length > 0) ? expRes.rows[0] : null;

    if (!songRow && !expRow) {
      return res.status(404).json({ success: false, error: 'Création introuvable.' });
    }

    const isExplorerOnly = Boolean(preferExplorerOnly || (!songRow && expRow));
    const item = songRow
      ? {
          id: songRow.id,
          title: songRow.title || 'Chanson Nzembo',
          style: songRow.style || 'Musique',
          occasion: songRow.occasion || '',
          artist: songRow.recipient ? `Pour ${songRow.recipient}` : ((expRow && expRow.artist) || 'Nzembo Studio'),
          audioUrl: songRow.audio_url || songRow.audio_url_2 || songRow.vocal_url || songRow.instrumental_url || '',
          videoUrl: songRow.video_url || '',
          coverUrl: songRow.album_cover || songRow.cover_url || (expRow && expRow.cover_url) || '',
          lyrics: songRow.lyrics || '',
          duration: (songRow.metadata && songRow.metadata.duration) ? Number(songRow.metadata.duration) : null,
          toolCategory: songRow.tool_category || 'generation',
          isExplorerOnly
        }
      : {
          id: expRow.id,
          title: expRow.title || 'Création Nzembo',
          style: expRow.style || 'Musique',
          occasion: expRow.occasion || '',
          artist: expRow.artist || 'Artiste Nzembo',
          audioUrl: expRow.audio_url || '',
          videoUrl: expRow.video_url || '',
          coverUrl: expRow.cover_url || '',
          lyrics: '',
          duration: null,
          toolCategory: expRow.tool_category || 'generation',
          isExplorerOnly: true
        };

    return res.json({ success: true, song: item, item });
  } catch (err) {
    await logAdminIncidentToDb({ severity: 'error', source: 'api-share', title: 'Erreur endpoint /api/share', message: err.message });
    return res.status(500).json({ success: false, error: 'Impossible de charger la création partagée.' });
  }
});

// ======================= NOTIFICATIONS UTILISATEUR (UNIQUES, IDEMPOTENTES & SUPPRESSION DÉFINITIVE) & INCIDENTS ADMIN =======================
function buildNotificationDedupeKey({ dedupeKey = '', userId = '', category = 'info', title = '', content = '' }) {
  const explicit = String(dedupeKey || '').trim();
  if (explicit) {
    return explicit.slice(0, 190);
  }
  const normalized = [
    String(userId || 'guest').trim().toLowerCase(),
    String(category || 'info').trim().toLowerCase(),
    String(title || '').trim().toLowerCase().replace(/\s+/g, ' '),
    String(content || '').trim().toLowerCase().replace(/\s+/g, ' '),
  ].join('|');
  return 'auto_' + crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 40);
}

app.get('/api/notifications', async (req, res) => {
  try {
    await ensureDbReady();
    const sbUser = await verifySupabaseJwt(req.headers.authorization);
    const userId = String((sbUser && sbUser.id) || req.query.userId || '').trim() || 'guest';
    const r = await query(
      `SELECT * FROM user_notifications
       WHERE (is_error IS NULL OR is_error = FALSE)
         AND COALESCE(LOWER(category), '') <> 'error'
         AND (target = 'all' OR target = $1 OR user_id = $1)
         AND NOT (COALESCE(deleted_by, '[]'::jsonb) ? $1)
       ORDER BY created_at DESC LIMIT 80`,
      [userId]
    );
    // Déduplication défensive par dedupe_key ou signature (titre + contenu)
    const seenKeys = new Set();
    const uniqueRows = [];
    for (const row of (r.rows || [])) {
      if (!row) continue;
      const sig = (row.dedupe_key && String(row.dedupe_key).trim())
        ? `k:${String(row.dedupe_key).trim()}`
        : `tc:${String(row.title || '').trim().toLowerCase()}|${String(row.content || '').trim().toLowerCase()}`;
      if (seenKeys.has(sig)) continue;
      seenKeys.add(sig);
      uniqueRows.push(row);
    }
    return res.json({ success: true, notifications: uniqueRows });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/notifications', async (req, res) => {
  try {
    await ensureDbReady();
    const sbUser = await verifySupabaseJwt(req.headers.authorization);
    const { userId, category = 'info', categoryLabel = 'Notification', badgeColor, title, subject = '', content, isError = false, dedupeKey = '' } = req.body || {};
    if (!title && !content) return res.status(400).json({ success: false, error: 'title ou content requis.' });

    // Séparation stricte : toute alerte ou erreur part uniquement vers l'administration, jamais chez l'utilisateur
    if (Boolean(isError) || String(category).toLowerCase() === 'error') {
      const incId = await logAdminIncidentToDb({
        severity: 'error',
        source: subject || 'app-client',
        title: title || 'Incident client',
        message: content || title,
        userId: (sbUser && sbUser.id) || userId || '',
      });
      return res.json({ success: true, id: incId, routedToAdmin: true });
    }

    const uid = String((sbUser && sbUser.id) || userId || 'guest').trim();
    const cleanTitle = String(title || 'Notification Nzembo').trim().slice(0, 250);
    const cleanSubject = String(subject || '').trim().slice(0, 250);
    const cleanContent = String(content || cleanTitle).trim();
    const finalDedupeKey = buildNotificationDedupeKey({
      dedupeKey,
      userId: uid,
      category,
      title: cleanTitle,
      content: cleanContent,
    });

    // Vérifier d'abord toute existence préalable par dedupe_key ou contenu identique pour cet utilisateur
    const existing = await query(
      `SELECT * FROM user_notifications
       WHERE user_id = $1
         AND (
           dedupe_key = $2
           OR (LOWER(TRIM(title)) = LOWER(TRIM($3)) AND LOWER(TRIM(content)) = LOWER(TRIM($4)))
         )
       ORDER BY created_at DESC LIMIT 1`,
      [uid, finalDedupeKey, cleanTitle, cleanContent]
    );
    if (existing.rows && existing.rows.length > 0) {
      return res.json({
        success: true,
        deduplicated: true,
        id: existing.rows[0].id,
        dedupeKey: finalDedupeKey,
        notification: existing.rows[0],
      });
    }

    const id = `notif_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    const colBadge = badgeColor || 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300';
    const ins = await query(
      `INSERT INTO user_notifications (id, user_id, target, category, category_label, badge_color, title, subject, content, is_error, dedupe_key)
       VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, FALSE, $9)
       ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL AND dedupe_key <> '' DO NOTHING
       RETURNING *`,
      [id, uid, category, categoryLabel, colBadge, cleanTitle, cleanSubject, cleanContent, finalDedupeKey]
    );

    if (!ins.rows || ins.rows.length === 0) {
      const raced = await query(
        `SELECT * FROM user_notifications WHERE user_id = $1 AND dedupe_key = $2 LIMIT 1`,
        [uid, finalDedupeKey]
      );
      return res.json({
        success: true,
        deduplicated: true,
        id: (raced.rows[0] && raced.rows[0].id) || id,
        dedupeKey: finalDedupeKey,
        notification: raced.rows[0] || null,
      });
    }

    return res.json({
      success: true,
      deduplicated: false,
      id: ins.rows[0].id,
      dedupeKey: finalDedupeKey,
      notification: ins.rows[0],
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Suppression définitive d'une notification individuelle en base de données
app.delete('/api/notifications/:id', async (req, res) => {
  try {
    await ensureDbReady();
    const sbUser = await verifySupabaseJwt(req.headers.authorization);
    const uid = String((sbUser && sbUser.id) || req.body?.userId || req.query?.userId || '').trim();
    const notifId = String(req.params.id || '').trim();
    const dedupeKey = String(req.body?.dedupeKey || req.query?.dedupeKey || '').trim();
    if (!notifId && !dedupeKey) {
      return res.status(400).json({ success: false, error: 'Identifiant de notification requis.' });
    }

    const found = await query(
      `SELECT id, user_id, target, dedupe_key FROM user_notifications
       WHERE id = $1 OR ($2 <> '' AND user_id = $3 AND dedupe_key = $2)
       LIMIT 5`,
      [notifId, dedupeKey, uid || 'guest']
    );

    let deletedPersonal = 0;
    let hiddenBroadcast = 0;
    for (const row of (found.rows || [])) {
      if (String(row.target || '') === 'all') {
        if (uid) {
          await query(
            `UPDATE user_notifications
             SET deleted_by = CASE
               WHEN NOT (COALESCE(deleted_by, '[]'::jsonb) ? $2)
               THEN COALESCE(deleted_by, '[]'::jsonb) || to_jsonb($2::text)
               ELSE COALESCE(deleted_by, '[]'::jsonb)
             END
             WHERE id = $1`,
            [row.id, uid]
          );
          hiddenBroadcast++;
        }
      } else {
        // Notification personnelle : vérifier propriétaire si uid disponible puis supprimer définitivement
        if (!uid || String(row.user_id) === uid || String(row.target) === uid || String(row.user_id) === 'guest') {
          const d = await query('DELETE FROM user_notifications WHERE id = $1', [row.id]);
          deletedPersonal += d.rowCount || 0;
        }
      }
    }

    return res.json({
      success: true,
      id: notifId,
      deletedPersonal,
      hiddenBroadcast,
      permanent: true,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Vider définitivement toutes les notifications d'un utilisateur en base de données
app.delete('/api/notifications', async (req, res) => {
  try {
    await ensureDbReady();
    const sbUser = await verifySupabaseJwt(req.headers.authorization);
    const uid = String((sbUser && sbUser.id) || req.body?.userId || req.query?.userId || '').trim();
    if (!uid) {
      return res.status(400).json({ success: false, error: 'userId requis.' });
    }

    const delRes = await query(
      `DELETE FROM user_notifications
       WHERE (user_id = $1 OR target = $1)
         AND COALESCE(target, '') <> 'all'`,
      [uid]
    );

    const hideRes = await query(
      `UPDATE user_notifications
       SET deleted_by = COALESCE(deleted_by, '[]'::jsonb) || to_jsonb($1::text)
       WHERE target = 'all'
         AND NOT (COALESCE(deleted_by, '[]'::jsonb) ? $1)`,
      [uid]
    );

    return res.json({
      success: true,
      cleared: true,
      deletedPersonal: delRes.rowCount || 0,
      hiddenBroadcast: hideRes.rowCount || 0,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Capture publique des incidents applicatifs -> strictement visible dans le panneau Admin
app.post('/api/admin/incidents', async (req, res) => {
  try {
    const b = req.body || {};
    const id = await logAdminIncidentToDb({
      severity: b.severity || 'error',
      source: b.source || 'app.nzembo.net',
      title: b.title || 'Incident technique',
      message: b.message || b.error || '',
      details: b.details || {},
      userId: b.userId || b.user_id || '',
      userEmail: b.userEmail || b.user_email || '',
      pageUrl: b.pageUrl || '',
    });
    return res.json({ success: true, id });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/admin/incidents', requireAdminAuth('overview'), async (_req, res) => {
  try {
    await ensureDbReady();
    const r = await query(`SELECT * FROM admin_incidents ORDER BY created_at DESC LIMIT 150`);
    const unresolvedCount = (r.rows || []).filter(i => !i.resolved).length;
    return res.json({ success: true, incidents: r.rows || [], unresolvedCount });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/admin/incidents/:id/resolve', requireAdminAuth('overview'), async (req, res) => {
  try {
    await ensureDbReady();
    const id = String(req.params.id || '');
    if (id === 'all') {
      await query(`UPDATE admin_incidents SET resolved = TRUE WHERE resolved = FALSE`);
    } else {
      await query(`UPDATE admin_incidents SET resolved = TRUE WHERE id = $1`, [id]);
    }
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/admin/incidents', requireAdminAuth('overview'), async (_req, res) => {
  try {
    await ensureDbReady();
    await query(`DELETE FROM admin_incidents`);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ======================= OTP CUSTOM MAILER (SI RESEND CONFIGURÉ) =======================
app.post('/api/auth/otp/send', async (req, res) => {
  try {
    await ensureDbReady();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const purpose = String(req.body?.purpose || 'auth').trim();
    const userName = String(req.body?.userName || '').trim();
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Adresse e-mail invalide.' });
    }
    if (!process.env.RESEND_API_KEY) {
      return res.json({ success: true, useSupabaseOtp: true, providerConfigured: false });
    }

    const code = String(crypto.randomInt(100000, 999999));
    const codeHash = crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');
    const id = `otp_${crypto.randomUUID()}`;
    await query(`DELETE FROM otp_codes WHERE LOWER(email) = LOWER($1) AND purpose = $2`, [email, purpose]);
    await query(
      `INSERT INTO otp_codes (id, email, purpose, code_hash, expires_at) VALUES ($1, $2, $3, $4, NOW() + INTERVAL '10 minutes')`,
      [id, email, purpose, codeHash]
    );

    const mail = renderOtpEmailHtml({ code, email, purpose, userName });
    const sentRes = await sendNzemboEmail({ to: email, ...mail });
    if (!sentRes.sent) {
      return res.json({ success: true, useSupabaseOtp: true, providerError: sentRes.error || 'fallback' });
    }
    return res.json({ success: true, useSupabaseOtp: false, sent: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/auth/otp/verify', async (req, res) => {
  try {
    await ensureDbReady();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const purpose = String(req.body?.purpose || 'auth').trim();
    const code = String(req.body?.code || '').trim();
    if (!email || !code) return res.status(400).json({ success: false, error: 'E-mail et code requis.' });

    const r = await query(
      `SELECT * FROM otp_codes WHERE LOWER(email) = LOWER($1) AND purpose = $2 AND verified = FALSE ORDER BY created_at DESC LIMIT 1`,
      [email, purpose]
    );
    if (!r.rows || r.rows.length === 0) {
      return res.status(400).json({ success: false, error: 'Aucun code actif pour cet e-mail. Redemande un code.' });
    }
    const row = r.rows[0];
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ success: false, error: 'Code expiré. Demande un nouveau code.' });
    }
    if (row.attempts >= 5) {
      return res.status(429).json({ success: false, error: 'Trop de tentatives. Demande un nouveau code.' });
    }

    const expectedHash = crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');
    if (expectedHash !== row.code_hash) {
      await query(`UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1`, [row.id]);
      return res.status(400).json({ success: false, error: 'Code incorrect. Vérifie les 6 chiffres reçus.' });
    }

    await query(`UPDATE otp_codes SET verified = TRUE WHERE id = $1`, [row.id]);
    return res.json({ success: true, verified: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ======================= ROUTES ADMIN PROTÉGÉES SUPABASE + NEON =======================
// 1. Bootstrap Super Admin (strictement si aucun super_admin actif n'existe encore)
app.post('/api/admin/auth/bootstrap', async (req, res) => {
  try {
    await ensureDbReady();
    const sbUser = await verifySupabaseJwt(req.headers.authorization);
    if (!sbUser) {
      return res.status(401).json({ success: false, error: 'Session requise.' });
    }

    const existingAdmins = await query(`SELECT COUNT(*)::int AS c FROM admin_collaborators WHERE role = 'super_admin' AND status = 'active'`);
    const existingSelf = await query(`SELECT * FROM admin_collaborators WHERE LOWER(email) = LOWER($1) LIMIT 1`, [sbUser.email]);

    if (existingSelf.rows.length > 0) {
      const col = existingSelf.rows[0];
      if (col.status === 'revoked') {
        return res.status(403).json({ success: false, error: 'Accès révoqué.' });
      }
      await query(`UPDATE admin_collaborators SET status = 'active', supabase_user_id = $2, updated_at = NOW() WHERE id = $1`, [col.id, sbUser.id]);
      return res.json({ success: true, authorized: true, member: { ...col, status: 'active' } });
    }

    if (Number(existingAdmins.rows[0]?.c || 0) > 0) {
      return res.status(403).json({
        success: false,
        authorized: false,
        error: 'Un administrateur principal existe déjà. Demande-lui de t\'ajouter comme collaborateur.',
      });
    }

    const id = `adm_${crypto.randomUUID()}`;
    const name = String(req.body?.name || sbUser.user_metadata?.full_name || sbUser.user_metadata?.name || sbUser.email.split('@')[0]).trim();
    const ins = await query(
      `INSERT INTO admin_collaborators (id, supabase_user_id, email, name, role, permissions, status, invited_by)
       VALUES ($1, $2, $3, $4, 'super_admin', $5::jsonb, 'active', 'system_bootstrap')
       RETURNING *`,
      [id, sbUser.id, sbUser.email.toLowerCase(), name, JSON.stringify(ROLE_DEFAULT_PERMISSIONS.super_admin)]
    );
    return res.json({ success: true, authorized: true, bootstrapped: true, member: ins.rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Vérifier si un e-mail est autorisé à se connecter à l'administration (pré-contrôle avant envoi OTP)
app.post('/api/admin/auth/precheck', async (req, res) => {
  try {
    await ensureDbReady();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, authorized: false, error: 'Adresse e-mail invalide.' });
    }
    const r = await query(
      `SELECT id, email, name, role, status FROM admin_collaborators WHERE LOWER(email) = LOWER($1) LIMIT 1`,
      [email]
    );
    if (!r.rows || r.rows.length === 0) {
      return res.status(403).json({
        success: false,
        authorized: false,
        error: "Accès refusé : cette adresse e-mail n'est pas autorisée dans l'administration Nzembo.",
      });
    }
    const col = r.rows[0];
    if (col.status === 'revoked') {
      return res.status(403).json({
        success: false,
        authorized: false,
        error: "Accès révoqué par l'administrateur principal.",
      });
    }
    return res.json({
      success: true,
      authorized: true,
      role: col.role,
      name: col.name,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Vérifier si un super_admin existe déjà (pour adapter le UI d'inscription Admin sans fuite de données)
app.get('/api/admin/auth/setup-status', async (_req, res) => {
  try {
    await ensureDbReady();
    const r = await query(`SELECT COUNT(*)::int AS c FROM admin_collaborators WHERE role = 'super_admin' AND status = 'active'`);
    return res.json({ success: true, needsBootstrap: Number(r.rows[0]?.c || 0) === 0 });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/admin/auth/me', requireAdminAuth(), async (req, res) => {
  return res.json({ success: true, authorized: true, user: req.adminUser });
});

// 2. Vue complète temps réel Admin (Neon + Supabase profiles & creations)
app.get('/api/admin/overview', requireAdminAuth('overview'), async (req, res) => {
  try {
    await ensureDbReady();
    const [uRes, sRes, txRes, payRes, wRes, promoRes, collabRes, visRes, incRes] = await Promise.all([
      query('SELECT id, name, email, credits, role, country, referral_code, referred_by, created_at FROM users ORDER BY created_at DESC'),
      query('SELECT * FROM songs ORDER BY created_at DESC LIMIT 200'),
      query('SELECT * FROM transactions ORDER BY created_at DESC LIMIT 200'),
      query('SELECT * FROM payment_transactions ORDER BY created_at DESC LIMIT 200'),
      query('SELECT * FROM withdrawals ORDER BY created_at DESC LIMIT 100'),
      query('SELECT * FROM promo_codes ORDER BY created_at DESC'),
      query('SELECT id, supabase_user_id, email, name, role, permissions, status, invited_by, created_at FROM admin_collaborators ORDER BY created_at ASC'),
      query('SELECT * FROM visit_events ORDER BY created_at DESC LIMIT 1000'),
      query('SELECT * FROM admin_incidents ORDER BY created_at DESC LIMIT 150').catch(() => ({ rows: [] })),
    ]);

    // Lire également les profils et créations existants dans Supabase
    const { url: sbUrl, anonKey: sbKey } = getSupabaseEnv();
    const authHdr = { apikey: sbKey, Authorization: `Bearer ${req.adminUser.accessToken}` };
    let sbProfiles = [];
    let sbCreations = [];
    try {
      const [pr, cr] = await Promise.all([
        fetch(`${sbUrl}/rest/v1/profiles?select=*&order=created_at.desc&limit=500`, { headers: authHdr }),
        fetch(`${sbUrl}/rest/v1/creations?select=*&order=created_at.desc&limit=500`, { headers: authHdr }),
      ]);
      if (pr.ok) sbProfiles = await pr.json().catch(() => []);
      if (cr.ok) sbCreations = await cr.json().catch(() => []);
    } catch {}

    // Fusionner utilisateurs Neon + Supabase Profiles sans doublons
    const userMap = new Map();
    const songCountByUser = new Map();
    const spentByUser = new Map();

    // Compter créations fusionnées
    const songMap = new Map();
    for (const s of (sbCreations || [])) {
      const sid = String(s.task_id || s.id);
      if (s.user_id) songCountByUser.set(s.user_id, (songCountByUser.get(s.user_id) || 0) + 1);
      songMap.set(sid, {
        id: s.id,
        userId: s.user_id || '',
        title: s.title || 'Création Studio',
        style: s.style || '',
        occasion: s.occasion || '',
        recipient: s.recipient || '',
        toolCategory: s.tool_category || 'generation',
        audioUrl: s.audio_url || '',
        videoUrl: s.video_url || '',
        albumCover: s.album_cover || s.cover_url || '',
        status: s.status || (s.is_processing ? 'processing' : 'completed'),
        createdAt: s.created_at,
      });
    }
    for (const s of (sRes.rows || [])) {
      const sid = String(s.task_id || s.id);
      if (!songMap.has(sid)) {
        if (s.user_id) songCountByUser.set(s.user_id, (songCountByUser.get(s.user_id) || 0) + 1);
        songMap.set(sid, {
          id: s.id,
          userId: s.user_id || '',
          title: s.title || 'Création Studio',
          style: s.style || '',
          occasion: s.occasion || '',
          recipient: s.recipient || '',
          toolCategory: s.tool_category || 'generation',
          audioUrl: s.audio_url || '',
          videoUrl: s.video_url || '',
          albumCover: s.cover_url || '',
          status: s.status || 'completed',
          createdAt: s.created_at,
        });
      }
    }

    for (const tx of (txRes.rows || [])) {
      if (tx.user_id) {
        const cur = spentByUser.get(tx.user_id) || { usd: 0, cdf: 0 };
        cur.usd += Number(tx.amount_usd || 0);
        cur.cdf += Number(tx.amount_cdf || 0);
        spentByUser.set(tx.user_id, cur);
      }
    }

    for (const p of (sbProfiles || [])) {
      const key = String(p.email || p.id).toLowerCase();
      const sp = spentByUser.get(p.id) || { usd: 0, cdf: 0 };
      userMap.set(key, {
        id: p.id,
        name: p.name || (p.email ? p.email.split('@')[0] : 'Artiste'),
        email: p.email || '',
        country: 'International',
        credits: Math.max(0, Number(p.credits) || 0),
        songs: songCountByUser.get(p.id) || 0,
        spentUSD: +sp.usd.toFixed(2),
        spentCDF: Math.round(sp.cdf),
        referralCode: p.referral_code || '',
        referrals: 0,
        createdAt: p.created_at,
      });
    }

    for (const u of (uRes.rows || [])) {
      const key = String(u.email || u.id).toLowerCase();
      const sp = spentByUser.get(u.id) || { usd: 0, cdf: 0 };
      if (userMap.has(key)) {
        const prev = userMap.get(key);
        prev.country = u.country || prev.country;
        prev.spentUSD = +(Math.max(prev.spentUSD, sp.usd)).toFixed(2);
        prev.spentCDF = Math.max(prev.spentCDF, Math.round(sp.cdf));
        if (Number(u.credits) !== prev.credits && Number(u.credits) > prev.credits) {
          prev.credits = Number(u.credits);
        }
      } else {
        userMap.set(key, {
          id: u.id,
          name: u.name || u.email.split('@')[0],
          email: u.email,
          country: u.country || 'RD Congo',
          credits: Math.max(0, Number(u.credits) || 0),
          songs: songCountByUser.get(u.id) || 0,
          spentUSD: +sp.usd.toFixed(2),
          spentCDF: Math.round(sp.cdf),
          referralCode: u.referral_code || '',
          referrals: 0,
          createdAt: u.created_at,
        });
      }
    }

    const users = Array.from(userMap.values()).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const songs = Array.from(songMap.values()).sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    // Mapper les transactions réelles (transactions + payment_transactions)
    const txList = (txRes.rows || []).map((t) => {
      const usr = users.find((u) => u.id === t.user_id);
      return {
        id: t.id,
        userId: t.user_id,
        client: usr ? usr.name : (t.user_id || 'Client Nzembo'),
        pack: t.pack || 'Recharge Crédits',
        credits: Number(t.credits) || 0,
        amountUSD: Number(t.amount_usd) || 0,
        amountCDF: Number(t.amount_cdf) || 0,
        method: t.method || 'SasPay',
        status: t.status || 'Payé',
        createdAt: t.created_at,
      };
    });

    // Inclure également les commandes payment_transactions PENDING / FAILED pour transparence temps réel
    const knownPayTxIds = new Set(txList.map((x) => x.id));
    for (const pt of (payRes.rows || [])) {
      if (!pt.credited && !knownPayTxIds.has(pt.id)) {
        txList.push({
          id: pt.id,
          userId: pt.user_id,
          client: pt.user_name || pt.user_email || pt.user_id,
          pack: `${pt.pack_name || 'Recharge'} (${pt.credits} cr.)${pt.promo_code ? ' · Promo ' + pt.promo_code : ''}`,
          credits: Number(pt.credits) || 0,
          amountUSD: Number(pt.amount) || 0,
          amountCDF: Math.round((Number(pt.amount) || 0) * 2850),
          method: 'SasPay',
          status: pt.status || 'PENDING',
          createdAt: pt.created_at,
        });
      }
    }

    const paidTxs = txList.filter((t) => String(t.status).toLowerCase() === 'payé' || String(t.status).toUpperCase() === 'SUCCESS');
    const creditsSold = paidTxs.reduce((acc, t) => acc + (Number(t.credits) || 0), 0);
    const grossRevenueUSD = +paidTxs.reduce((acc, t) => acc + (Number(t.amountUSD) || 0), 0).toFixed(2);
    const grossRevenueCDF = Math.round(grossRevenueUSD * 2850);

    // Agrégation du trafic réel depuis visit_events
    const visits = visRes.rows || [];
    const totalVisits = visits.length;
    const countGroup = (arr, keyFn) => {
      const map = new Map();
      arr.forEach((v) => {
        const k = keyFn(v);
        map.set(k, (map.get(k) || 0) + 1);
      });
      return Array.from(map.entries())
        .map(([name, count]) => ({ name, count, pct: totalVisits > 0 ? Math.round((count / totalVisits) * 100) : 0 }))
        .sort((a, b) => b.count - a.count);
    };

    const traffic = {
      totalVisits,
      sources: countGroup(visits, (v) => v.referrer_source || 'direct'),
      devices: countGroup(visits, (v) => v.device_type || 'desktop'),
      browsers: countGroup(visits, (v) => v.browser || 'Navigateur'),
      geography: countGroup(visits, (v) => v.country || 'International'),
    };

    return res.json({
      success: true,
      stats: {
        totalUsers: users.length,
        totalSongs: songs.length,
        creditsSold,
        grossRevenueUSD,
        grossRevenueCDF,
      },
      users: req.adminUser.permissions.users || req.adminUser.role === 'super_admin' ? users : [],
      songs: req.adminUser.permissions.songs || req.adminUser.role === 'super_admin' ? songs : [],
      transactions: req.adminUser.permissions.finances || req.adminUser.role === 'super_admin' ? txList : [],
      withdrawals: wRes.rows || [],
      promos: promoRes.rows || [],
      collaborators: collabRes.rows || [],
      incidents: incRes.rows || [],
      traffic,
    });
  } catch (err) {
    console.error('❌ [Admin Overview Error]:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Créditer un utilisateur depuis l'Admin (réel Neon + Supabase)
app.post('/api/admin/users/credit', requireAdminAuth('users'), async (req, res) => {
  try {
    await ensureDbReady();
    const { userId, email, name, amount } = req.body || {};
    const num = parseInt(amount, 10);
    if (!Number.isInteger(num) || num === 0) {
      return res.status(400).json({ success: false, error: 'Quantité de crédits invalide.' });
    }

    let uRes = await query(`SELECT * FROM users WHERE id = $1 OR LOWER(email) = LOWER($2) LIMIT 1`, [userId || '', email || '']);
    let dbUserId = userId || ('usr_' + Date.now());
    let newBalance = Math.max(0, num);

    if (uRes.rows.length > 0) {
      dbUserId = uRes.rows[0].id;
      const upd = await query(`UPDATE users SET credits = GREATEST(0, COALESCE(credits, 0) + $1) WHERE id = $2 RETURNING *`, [num, dbUserId]);
      newBalance = Number(upd.rows[0].credits) || 0;
    } else {
      const ins = await query(
        `INSERT INTO users (id, name, email, credits) VALUES ($1, $2, $3, $4) RETURNING *`,
        [dbUserId, name || 'Artiste Nzembo', (email || `${dbUserId}@users.nzembo.local`).toLowerCase(), Math.max(0, num)]
      );
      newBalance = Number(ins.rows[0].credits) || 0;
    }

    // Mettre à jour Supabase profiles si UUID
    if (String(dbUserId).includes('-')) {
      const { url: sbUrl, anonKey: sbKey } = getSupabaseEnv();
      await fetch(`${sbUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(dbUserId)}`, {
        method: 'PATCH',
        headers: {
          apikey: sbKey,
          Authorization: `Bearer ${req.adminUser.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ credits: newBalance }),
      }).catch(() => {});
    }

    await query(
      `INSERT INTO user_notifications (id, user_id, target, category, category_label, badge_color, title, subject, content, is_error)
       VALUES ($1, $2, $2, 'info', 'Crédits Admin', 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300', $3, $4, $5, FALSE)`,
      [
        `notif_adm_${Date.now()}`,
        dbUserId,
        num > 0 ? 'Crédits ajoutés par l\'équipe Nzembo' : 'Ajustement de crédits',
        `${num > 0 ? '+' : ''}${num} crédits (solde : ${newBalance})`,
        `L'administration Nzembo a mis à jour ton solde (${num > 0 ? '+' : ''}${num} crédits). Nouveau solde : ${newBalance} crédits.`,
      ]
    );

    return res.json({ success: true, userId: dbUserId, credits: newBalance });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 4. CRUD Codes Promos réel
app.get('/api/admin/promos', requireAdminAuth('promos'), async (_req, res) => {
  try {
    await ensureDbReady();
    const r = await query(`SELECT * FROM promo_codes ORDER BY created_at DESC`);
    return res.json({ success: true, promos: r.rows });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/promos', requireAdminAuth('promos'), async (req, res) => {
  try {
    await ensureDbReady();
    const { code, discountType = 'percent', discountValue, minCredits = 1, maxUses = null, expiresAt = null, isActive = true, description = '' } = req.body || {};
    const cleanCode = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const val = Number(discountValue);
    if (!cleanCode || cleanCode.length < 2) {
      return res.status(400).json({ success: false, error: 'Code promo requis (min. 2 caractères alphanumériques).' });
    }
    if (!Number.isFinite(val) || val <= 0) {
      return res.status(400).json({ success: false, error: 'Valeur de réduction invalide.' });
    }
    if (discountType === 'percent' && val > 95) {
      return res.status(400).json({ success: false, error: 'La réduction en pourcentage ne peut pas dépasser 95%.' });
    }

    const id = `prm_${crypto.randomUUID()}`;
    const r = await query(
      `INSERT INTO promo_codes (id, code, discount_type, discount_value, min_credits, max_uses, expires_at, is_active, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        id,
        cleanCode,
        discountType === 'fixed_usd' ? 'fixed_usd' : 'percent',
        val,
        Math.max(1, parseInt(minCredits, 10) || 1),
        maxUses ? Math.max(1, parseInt(maxUses, 10)) : null,
        expiresAt ? new Date(expiresAt) : null,
        Boolean(isActive),
        String(description || '').slice(0, 250),
        req.adminUser.email,
      ]
    );
    return res.json({ success: true, promo: r.rows[0] });
  } catch (err) {
    if (/unique|duplicate/i.test(err.message)) {
      return res.status(409).json({ success: false, error: 'Ce code promo existe déjà.' });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/admin/promos/:id', requireAdminAuth('promos'), async (req, res) => {
  try {
    await ensureDbReady();
    const { isActive, discountValue, discountType, maxUses, expiresAt } = req.body || {};
    const r = await query(
      `UPDATE promo_codes
       SET is_active = COALESCE($2, is_active),
           discount_value = COALESCE($3, discount_value),
           discount_type = COALESCE($4, discount_type),
           max_uses = CASE WHEN $5::text = 'UNSET' THEN NULL ELSE COALESCE($6::int, max_uses) END,
           expires_at = CASE WHEN $7::text = 'UNSET' THEN NULL ELSE COALESCE($8::timestamp, expires_at) END,
           updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        req.params.id,
        isActive === undefined ? null : Boolean(isActive),
        discountValue === undefined ? null : Number(discountValue),
        discountType || null,
        maxUses === null ? 'UNSET' : '',
        maxUses === null || maxUses === undefined ? null : parseInt(maxUses, 10),
        expiresAt === null ? 'UNSET' : '',
        expiresAt ? new Date(expiresAt) : null,
      ]
    );
    if (r.rows.length === 0) return res.status(404).json({ success: false, error: 'Code promo introuvable.' });
    return res.json({ success: true, promo: r.rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/admin/promos/:id', requireAdminAuth('promos'), async (req, res) => {
  try {
    await ensureDbReady();
    await query(`DELETE FROM promo_codes WHERE id = $1`, [req.params.id]);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 4b. Suppression administrateur d'une création (base de données + Explorer + fichiers Cloudflare R2)
app.delete('/api/admin/songs/:id', requireAdminAuth('songs'), async (req, res) => {
  try {
    await ensureDbReady();
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'id requis.' });

    const extraMediaUrls = Array.isArray(req.body?.mediaUrls) ? req.body.mediaUrls : [];
    const r2Cleanup = await purgeCreationMediaFromR2(id, {
      extraMediaUrls,
      authHeader: req.headers.authorization || '',
    }).catch((err) => ({ deletedKeys: [], errors: [err.message] }));

    await query('DELETE FROM songs WHERE id = $1 OR task_id = $1', [id]);
    await query('DELETE FROM explorer_posts WHERE id = $1 OR original_song_id = $1', [id]);

    // Nettoyer aussi la ligne de métadonnées dans Supabase creations si présente
    try {
      const { url: sbUrl, anonKey } = getSupabaseEnv();
      const sbKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || anonKey || '').trim();
      if (sbUrl && sbKey) {
        const cleanId = encodeURIComponent(id);
        await fetch(`${sbUrl}/rest/v1/creations?or=(id.eq.${cleanId},task_id.eq.${cleanId})`, {
          method: 'DELETE',
          headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` },
        }).catch(() => {});
      }
    } catch {}

    return res.json({ success: true, id, deletedR2Keys: r2Cleanup.deletedKeys || [] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Gestion des collaborateurs Admin
app.get('/api/admin/collaborators', requireAdminAuth('team'), async (_req, res) => {
  try {
    await ensureDbReady();
    const r = await query(`SELECT id, supabase_user_id, email, name, role, permissions, status, invited_by, created_at FROM admin_collaborators ORDER BY created_at ASC`);
    return res.json({ success: true, collaborators: r.rows });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/collaborators', requireAdminAuth('team'), async (req, res) => {
  try {
    await ensureDbReady();
    const { email, name = '', role = 'collaborator', permissions, password = '', supabaseUserId = '' } = req.body || {};
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return res.status(400).json({ success: false, error: 'Adresse e-mail valide requise.' });
    }
    const safeRole = ['admin', 'finance', 'moderator', 'support', 'collaborator'].includes(role) ? role : 'collaborator';
    const perms = permissions && typeof permissions === 'object' ? permissions : (ROLE_DEFAULT_PERMISSIONS[safeRole] || ROLE_DEFAULT_PERMISSIONS.collaborator);
    const cleanName = String(name || cleanEmail.split('@')[0]).trim();

    let resolvedSbUserId = String(supabaseUserId || '').trim() || null;
    if (!resolvedSbUserId && password && String(password).length >= 6) {
      const { url: sbUrl, anonKey: sbKey } = getSupabaseEnv();
      try {
        const sbResp = await fetch(`${sbUrl}/auth/v1/signup`, {
          method: 'POST',
          headers: { apikey: sbKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: cleanEmail,
            password: String(password),
            data: { full_name: cleanName, name: cleanName, role: safeRole },
          }),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined,
        });
        const sbJson = await sbResp.json().catch(() => ({}));
        if (sbJson && (sbJson.user?.id || sbJson.id)) {
          resolvedSbUserId = sbJson.user?.id || sbJson.id;
        }
      } catch {}
    }

    const id = `adm_${crypto.randomUUID()}`;
    const r = await query(
      `INSERT INTO admin_collaborators (id, supabase_user_id, email, name, role, permissions, status, invited_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'active', $7)
       ON CONFLICT (email) DO UPDATE SET
         name = EXCLUDED.name,
         role = EXCLUDED.role,
         permissions = EXCLUDED.permissions,
         supabase_user_id = COALESCE(NULLIF(EXCLUDED.supabase_user_id, ''), admin_collaborators.supabase_user_id),
         status = 'active',
         updated_at = NOW()
       RETURNING *`,
      [id, resolvedSbUserId, cleanEmail, cleanName, safeRole, JSON.stringify(perms), req.adminUser.email]
    );

    const invEmail = renderCollabInviteEmailHtml({
      name: r.rows[0].name,
      role: safeRole,
      adminUrl: process.env.ADMIN_URL || 'https://admin.nzembo.net',
      invitedBy: req.adminUser.name || req.adminUser.email,
    });
    sendNzemboEmail({ to: cleanEmail, ...invEmail }).catch(() => {});

    return res.json({ success: true, collaborator: r.rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.patch('/api/admin/collaborators/:id', requireAdminAuth('team'), async (req, res) => {
  try {
    await ensureDbReady();
    const { role, status, permissions, name } = req.body || {};
    const r = await query(`SELECT * FROM admin_collaborators WHERE id = $1`, [req.params.id]);
    if (r.rows.length === 0) return res.status(404).json({ success: false, error: 'Collaborateur introuvable.' });
    if (r.rows[0].role === 'super_admin' && status === 'revoked') {
      return res.status(400).json({ success: false, error: 'Impossible de révoquer l\'administrateur principal.' });
    }

    const upd = await query(
      `UPDATE admin_collaborators
       SET role = COALESCE($2, role),
           status = COALESCE($3, status),
           permissions = COALESCE($4::jsonb, permissions),
           name = COALESCE(NULLIF($5, ''), name),
           updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        req.params.id,
        role || null,
        status || null,
        permissions ? JSON.stringify(permissions) : null,
        name || '',
      ]
    );
    return res.json({ success: true, collaborator: upd.rows[0] });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/admin/collaborators/:id', requireAdminAuth('team'), async (req, res) => {
  try {
    await ensureDbReady();
    const r = await query(`SELECT role FROM admin_collaborators WHERE id = $1`, [req.params.id]);
    if (r.rows[0] && r.rows[0].role === 'super_admin') {
      return res.status(400).json({ success: false, error: 'Impossible de supprimer l\'administrateur principal.' });
    }
    await query(`DELETE FROM admin_collaborators WHERE id = $1`, [req.params.id]);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Retraits & Diffusion messages Admin
app.post('/api/admin/withdrawals/:id/decision', requireAdminAuth('affiliation'), async (req, res) => {
  try {
    await ensureDbReady();
    const { decision } = req.body || {};
    const status = decision === 'approve' ? 'Validé' : 'Refusé';
    const r = await query(`UPDATE withdrawals SET status = $2 WHERE id = $1 RETURNING *`, [req.params.id, status]);
    if (r.rows.length === 0) return res.status(404).json({ success: false, error: 'Demande introuvable.' });
    const w = r.rows[0];
    await query(
      `INSERT INTO user_notifications (id, user_id, target, category, category_label, badge_color, title, subject, content, is_error)
       VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, FALSE)`,
      [
        `notif_w_${Date.now()}`,
        w.user_id || 'all',
        decision === 'approve' ? 'promo' : 'info',
        decision === 'approve' ? 'Retrait confirmé' : 'Statut retrait',
        decision === 'approve' ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700',
        decision === 'approve' ? 'Virement effectué' : 'Demande de retrait refusée',
        `${w.amount_local} (${w.credits_converted} crédits)`,
        decision === 'approve'
          ? `Ta demande de retrait (${w.amount_local}) via ${w.method} a été validée.`
          : `Ta demande de retrait (${w.amount_local}) a été refusée.`,
      ]
    );
    return res.json({ success: true, withdrawal: w });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/broadcast', requireAdminAuth('messages'), async (req, res) => {
  try {
    await ensureDbReady();
    const { category = 'annonce', categoryLabel = 'Annonce Nzembo', title, subject = '', content, target = 'all' } = req.body || {};
    if (!title || !content) return res.status(400).json({ success: false, error: 'Titre et message requis.' });
    const badgeMap = {
      annonce: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300',
      promo: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
      info: 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300',
      update: 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300',
    };
    const id = `msg_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    await query(
      `INSERT INTO user_notifications (id, user_id, target, category, category_label, badge_color, title, subject, content, is_error)
       VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, FALSE)`,
      [id, target, category, categoryLabel, badgeMap[category] || badgeMap.annonce, title, subject, content]
    );
    return res.json({ success: true, id });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

registerSaspayRoutes(app);

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`🚀 [Nzembo Backend Server] Actif sur http://localhost:${PORT}`);
  });
}

module.exports = { app, ensureDbReady, registerEngineProxyRoutes, registerR2StorageRoutes };
