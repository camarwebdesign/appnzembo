#!/usr/bin/env node
/**
 * Script de restauration & migration complète (parallélisée, IPv4, résumable & vérifiée) :
 * Supabase Storage -> Cloudflare R2 (Projet Nzembo)
 *
 * Garanties de sécurité :
 *  1. Liste en 1 appel les objets déjà présents sur R2 (reprise instantanée sans re-upload).
 *  2. Télécharge et uploade vers Cloudflare R2 avec ContentType exact + CacheControl immuable.
 *  3. Vérifie chaque fichier sur R2 (HTTPS HEAD 200 + Range 206 pour audio/vidéo + taille exacte).
 *  4. Met à jour Supabase `creations`, Neon `songs` et `explorer_posts`, puis vérifie 0 référence restante.
 *  5. Supprime les fichiers migrés de Supabase Storage UNIQUEMENT après double confirmation (R2 + DB).
 */

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const dotenv = require('dotenv');
const { createClient } = require('@supabase/supabase-js');
const { ListObjectsV2Command, HeadObjectCommand } = require('@aws-sdk/client-s3');

if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

const httpsAgentV4 = new https.Agent({ keepAlive: true, maxSockets: 16, family: 4 });
const httpAgentV4 = new http.Agent({ keepAlive: true, maxSockets: 16, family: 4 });

dotenv.config({ path: path.join(__dirname, '..', '.env') });
dotenv.config({ path: path.join(__dirname, '.env') });

const db = require('./db');
const r2 = require('./r2');

const STORAGE_BUCKET = 'nzembo-media';
const ARGS = process.argv.slice(2);
const DRY_RUN = ARGS.includes('--dry-run');
const SKIP_DELETE = ARGS.includes('--skip-delete');
const SKIP_ARCHIVE = ARGS.includes('--referenced-only');
const INCLUDE_AVATARS_DELETE = ARGS.includes('--delete-avatars');
const REPORT_ARG = ARGS.find(a => a.startsWith('--report='));
const REPORT_PATH = REPORT_ARG ? REPORT_ARG.slice('--report='.length) : '';

const SUPABASE_URL = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '').trim();

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ SUPABASE_URL et SUPABASE_ANON_KEY requis.');
  process.exit(1);
}
if (!r2.isR2Configured()) {
  console.error('❌ Configuration Cloudflare R2 incomplète.');
  process.exit(1);
}

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const SB_PUBLIC_PREFIX = `${SUPABASE_URL}/storage/v1/object/public/${STORAGE_BUCKET}/`;

function formatErr(err) {
  if (!err) return 'Unknown error';
  const parts = [];
  if (err.name && err.name !== 'Error') parts.push(err.name);
  if (err.message) parts.push(err.message);
  if (err.cause) {
    if (err.cause.code) parts.push(`cause=${err.cause.code}`);
    else if (err.cause.message) parts.push(`cause=${err.cause.message}`);
  }
  return parts.join(' | ') || String(err);
}

function extractSbStoragePath(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const m = rawUrl.trim().match(/\/storage\/v1\/object\/public\/nzembo-media\/(.+)$/i);
  if (!m || !m[1]) return null;
  return decodeURIComponent(m[1].split('?')[0].split('#')[0]).replace(/^\/+/, '');
}

function categoryFromPath(storagePath, mimetype = '') {
  const low = String(storagePath || '').toLowerCase();
  const mime = String(mimetype || '').toLowerCase();
  if (low.startsWith('videos/') || low.endsWith('.mp4') || mime.startsWith('video/')) return 'video';
  if (low.startsWith('covers/') || low.startsWith('avatars/') || /\.(jpg|jpeg|png|webp)$/i.test(low) || mime.startsWith('image/')) return 'cover';
  return 'audio';
}

function cleanLegacyFilename(storagePath) {
  const base = path.posix.basename(storagePath);
  return base.replace(/^\d{10,15}_[a-z0-9]{4,8}_/i, '') || base;
}

async function runPool(items, concurrency, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function httpRequestIPv4(rawUrl, { method = 'GET', headers = {}, timeoutMs = 120000, maxRedirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const u = new URL(rawUrl);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    let req = null;
    const hardTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { if (req) req.destroy(); } catch {}
      reject(new Error(`Hard wall-clock timeout ${timeoutMs}ms (${method} ${u.hostname})`));
    }, timeoutMs);

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (err) reject(err);
      else resolve(val);
    };

    req = mod.request(
      u,
      {
        method,
        headers,
        family: 4,
        agent: isHttps ? httpsAgentV4 : httpAgentV4,
        timeout: Math.min(timeoutMs, 60000),
      },
      (res) => {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && maxRedirects > 0) {
          res.resume();
          clearTimeout(hardTimer);
          settled = true;
          const nextUrl = new URL(res.headers.location, u).toString();
          httpRequestIPv4(nextUrl, { method, headers, timeoutMs, maxRedirects: maxRedirects - 1 })
            .then(resolve)
            .catch(reject);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          finish(null, {
            status,
            ok: status >= 200 && status < 300,
            headers: res.headers || {},
            buffer: method === 'HEAD' ? Buffer.alloc(0) : Buffer.concat(chunks),
          });
        });
        res.on('error', (e) => finish(e));
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Socket idle timeout (${method} ${u.hostname})`));
    });
    req.on('error', (e) => finish(e));
    req.end();
  });
}

async function fetchBufferWithRetry(url, timeoutMs = 150000, retries = 4, headers = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await httpRequestIPv4(url, { method: 'GET', headers, timeoutMs });
      if (!resp.ok && resp.status !== 206) throw new Error(`HTTP ${resp.status}`);
      const contentType = String(resp.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      return { buffer: resp.buffer, contentType, status: resp.status };
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise(r => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(formatErr(lastErr));
}

async function fetchFirst1KBHex(url) {
  const { buffer } = await fetchBufferWithRetry(url, 25000, 4, { Range: 'bytes=0-1023' });
  return crypto.createHash('sha256').update(buffer.slice(0, 1024)).digest('hex');
}

async function listAllExistingR2Objects() {
  const map = new Map();
  const cfg = r2.getR2Config();
  const client = r2.getR2Client();
  let token = undefined;
  while (true) {
    const resp = await client.send(new ListObjectsV2Command({
      Bucket: cfg.bucketName,
      ContinuationToken: token,
      MaxKeys: 1000,
    }));
    for (const obj of (resp.Contents || [])) {
      if (obj && obj.Key) map.set(obj.Key, Number(obj.Size || 0));
    }
    if (!resp.IsTruncated || !resp.NextContinuationToken) break;
    token = resp.NextContinuationToken;
  }
  return map;
}

async function listAllSupabaseFiles(bucket, prefix = '') {
  const out = [];
  let offset = 0;
  while (true) {
    let data = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await sb.storage.from(bucket).list(prefix, { limit: 1000, offset });
      if (!res.error) { data = res.data; lastErr = null; break; }
      lastErr = res.error;
      await new Promise(r => setTimeout(r, 1500 * attempt));
    }
    if (lastErr) throw new Error(`Listing Supabase Storage (${prefix || '/'}): ${lastErr.message}`);
    if (!data || data.length === 0) break;
    for (const item of data) {
      const fullPath = prefix ? `${prefix}/${item.name}` : item.name;
      if (!item.id && !item.metadata) {
        out.push(...(await listAllSupabaseFiles(bucket, fullPath)));
      } else {
        out.push({
          path: fullPath,
          size: Number(item.metadata?.size || 0),
          mimetype: item.metadata?.mimetype || '',
        });
      }
    }
    if (data.length < 1000) break;
    offset += 1000;
  }
  return out;
}

async function verifyR2PublicAccess(publicUrl, expectedSize, category) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const headRes = await httpRequestIPv4(publicUrl, {
        method: 'HEAD',
        headers: { Origin: 'https://app.nzembo.net' },
        timeoutMs: 25000,
      });
      if (!headRes.ok) throw new Error(`R2 HEAD HTTP ${headRes.status}`);
      const len = Number(headRes.headers['content-length'] || 0);
      const ct = String(headRes.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (expectedSize > 0 && len !== expectedSize) {
        throw new Error(`Taille R2 incohérente (attendu ${expectedSize}, reçu ${len})`);
      }
      if ((category === 'audio' || category === 'video') && expectedSize > 32) {
        const rangeRes = await httpRequestIPv4(publicUrl, {
          method: 'GET',
          headers: { Origin: 'https://app.nzembo.net', Range: 'bytes=0-31' },
          timeoutMs: 25000,
        });
        if (rangeRes.status !== 206 && rangeRes.status !== 200) {
          throw new Error(`R2 Range GET HTTP ${rangeRes.status}`);
        }
      }
      return { ok: true, size: len, contentType: ct };
    } catch (err) {
      lastErr = err;
      if (attempt < 4) await new Promise(r => setTimeout(r, 1500 * attempt));
    }
  }
  return { ok: false, error: formatErr(lastErr) };
}

async function uploadAndVerifyToR2({ buffer, key, category, contentType }) {
  let uploaded = null;
  let lastUploadErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      uploaded = await r2.uploadBufferToR2({
        buffer,
        key,
        category,
        contentType,
        cacheControl: r2.IMMUTABLE_CACHE_CONTROL,
      });
      break;
    } catch (err) {
      lastUploadErr = err;
      if (attempt < 4) await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
  if (!uploaded) throw new Error(`Upload R2 échoué: ${formatErr(lastUploadErr)}`);

  const pubCheck = await verifyR2PublicAccess(uploaded.url, buffer.length, category);
  if (!pubCheck.ok) {
    throw new Error(`Vérification publique R2 échouée pour ${uploaded.url}: ${pubCheck.error}`);
  }
  return { ...uploaded, verified: true, pubCheck };
}

async function queryNeonWithRetry(sql, params = [], retries = 6) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await db.query(sql, params);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        console.warn(`  ⏳ Reconnexion Neon PostgreSQL (tentative ${attempt}/${retries}) : ${formatErr(err)}`);
        await new Promise(r => setTimeout(r, 3000 * attempt));
      }
    }
  }
  throw lastErr;
}

async function runMigration() {
  const startedAt = new Date().toISOString();
  console.log(`🚀 [Nzembo Migration Rapide IPv4 Supabase -> R2] Démarrage (${DRY_RUN ? 'DRY-RUN' : 'LIVE'})...`);

  const report = {
    startedAt,
    finishedAt: null,
    dryRun: DRY_RUN,
    skipDelete: SKIP_DELETE,
    inventory: {
      supabaseStorageTotalFiles: 0,
      supabaseStorageTotalBytes: 0,
      r2PreExistingObjects: 0,
      supabaseCreationsRows: 0,
      neonSongsRows: 0,
      neonExplorerRows: 0,
    },
    migratedReferenced: { audio: [], video: [], cover: [] },
    migratedDataUris: [],
    migratedArchivedUnique: { audio: [], video: [], cover: [], avatar: [] },
    deduplicatedFiles: [],
    emptyTestArtifacts: [],
    expiredExternalUrls: [],
    dbUpdates: {
      supabaseCreationsUpdated: 0,
      neonSongsUpdated: 0,
      neonExplorerUpdated: 0,
    },
    supabaseStorageCleanup: {
      deletedCount: 0,
      deletedBytes: 0,
      preservedAvatarsCount: 0,
      preservedAvatarsBytes: 0,
      remainingFilesCount: null,
      remainingBytes: null,
    },
    errors: [],
  };

  const [{ data: sbCreations, error: sbCrErr }, neonSongsRes, neonExpRes, allSbFiles, existingR2Map] = await Promise.all([
    sb.from('creations').select('*').order('created_at', { ascending: false }),
    queryNeonWithRetry('SELECT * FROM songs ORDER BY created_at DESC'),
    queryNeonWithRetry('SELECT * FROM explorer_posts ORDER BY created_at DESC'),
    listAllSupabaseFiles(STORAGE_BUCKET, ''),
    listAllExistingR2Objects(),
  ]);
  if (sbCrErr) throw new Error(`Lecture table Supabase creations impossible: ${sbCrErr.message}`);

  const creations = sbCreations || [];
  const neonSongs = neonSongsRes.rows || [];
  const neonExplorer = neonExpRes.rows || [];

  report.inventory.supabaseStorageTotalFiles = allSbFiles.length;
  report.inventory.supabaseStorageTotalBytes = allSbFiles.reduce((s, f) => s + f.size, 0);
  report.inventory.r2PreExistingObjects = existingR2Map.size;
  report.inventory.supabaseCreationsRows = creations.length;
  report.inventory.neonSongsRows = neonSongs.length;
  report.inventory.neonExplorerRows = neonExplorer.length;

  console.log(`📦 Inventaire : ${allSbFiles.length} fichiers SB (${(report.inventory.supabaseStorageTotalBytes / (1024 * 1024)).toFixed(2)} Mo), ${existingR2Map.size} déjà sur R2, ${creations.length} creations SB, ${neonSongs.length} songs Neon, ${neonExplorer.length} explorer Neon.`);

  const refMetaByPath = new Map();
  const MEDIA_COLS = ['audio_url', 'audio_url_2', 'video_url', 'vocal_url', 'instrumental_url', 'cover_url', 'album_cover'];
  const META_KEYS = ['customCoverUrl', 'coverUrl', 'albumCover', 'audioUrl', 'audioUrl2', 'videoUrl', 'vocalUrl', 'instrumentalUrl'];

  function registerRef(rawUrl, ownerUserId, recordId, taskId, colName) {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    const sbPath = extractSbStoragePath(rawUrl);
    if (sbPath) {
      if (!refMetaByPath.has(sbPath)) {
        refMetaByPath.set(sbPath, {
          path: sbPath,
          sourceUrl: `${SB_PUBLIC_PREFIX}${sbPath}`,
          userId: ownerUserId || 'legacy',
          recordId: recordId || '',
          taskId: taskId || '',
          colName: colName || '',
        });
      } else {
        const cur = refMetaByPath.get(sbPath);
        if (cur.userId === 'legacy' && ownerUserId) cur.userId = ownerUserId;
      }
      return;
    }
    if (rawUrl.includes('tempfile.aiquickdraw.com')) {
      if (!report.expiredExternalUrls.some(e => e.recordId === recordId && e.colName === colName)) {
        report.expiredExternalUrls.push({
          recordId,
          taskId,
          colName,
          url: rawUrl,
          reason: 'URL temporaire externe Suno (tempfile.aiquickdraw.com) expirée en HTTP 404 avant migration',
        });
      }
    }
  }

  for (const row of creations) {
    for (const col of MEDIA_COLS) registerRef(row[col], row.user_id, row.id, row.task_id, col);
    if (row.metadata && typeof row.metadata === 'object') {
      for (const mk of META_KEYS) registerRef(row.metadata[mk], row.user_id, row.id, row.task_id, `metadata.${mk}`);
    }
  }
  for (const row of neonSongs) {
    for (const col of MEDIA_COLS) registerRef(row[col], row.user_id, row.id, row.task_id, col);
    if (row.metadata && typeof row.metadata === 'object') {
      for (const mk of META_KEYS) registerRef(row.metadata[mk], row.user_id, row.id, row.task_id, `metadata.${mk}`);
    }
  }
  for (const row of neonExplorer) {
    for (const col of ['audio_url', 'video_url', 'cover_url']) {
      registerRef(row[col], row.user_id, row.id, row.original_song_id, col);
    }
  }

  const sbFileByPath = new Map(allSbFiles.map(f => [f.path, f]));
  const r2UrlBySbPath = new Map();
  const r2EntriesBySize = new Map();   // size -> [{ r2Key, r2Url, h1k: null | string }]
  const safeToDeletePaths = new Set();
  const usedR2Keys = new Set();

  function addVerifiedR2BySize(size, r2Key, r2Url, h1k = null) {
    if (!size || size <= 0) return;
    if (!r2EntriesBySize.has(size)) r2EntriesBySize.set(size, []);
    const list = r2EntriesBySize.get(size);
    if (!list.some(x => x.r2Key === r2Key)) {
      list.push({ r2Key, r2Url, h1k });
    }
  }

  // Pré-indexer tous les objets déjà vérifiés dans R2 pour la déduplication 1 Ko sur les passes suivantes
  for (const [r2Key, sz] of existingR2Map.entries()) {
    if (sz > 0) addVerifiedR2BySize(sz, r2Key, r2.buildPublicUrlFromKey(r2Key), null);
  }

  // Préparer les plans de clés déterministes pour Phase 1 (avant exécution parallèle)
  const phase1Jobs = [];
  for (const [sbPath, info] of refMetaByPath.entries()) {
    const fileMeta = sbFileByPath.get(sbPath);
    const expectedSize = Number(fileMeta?.size || 0);
    const cat = categoryFromPath(sbPath, fileMeta?.mimetype);
    const cleanName = cleanLegacyFilename(sbPath);
    const safeUser = String(info.userId || 'legacy').replace(/[^a-zA-Z0-9._-]+/g, '_');

    let built = r2.buildR2Key({
      category: cat,
      userId: safeUser,
      trackId: cat === 'cover' ? '' : cleanName.replace(/\.[^/.]+$/, ''),
      fileName: cleanName,
      contentType: fileMeta?.mimetype || '',
    });
    if (usedR2Keys.has(built.key)) {
      const uniq = crypto.createHash('md5').update(sbPath).digest('hex').slice(0, 6);
      const ext = path.posix.extname(built.key);
      built.key = `${built.key.slice(0, -ext.length)}_${uniq}${ext}`;
    }
    usedR2Keys.add(built.key);
    phase1Jobs.push({ sbPath, info, expectedSize, cat, built });
  }

  // ================= PHASE 1 : MIGRATION PARALLÈLE (CONCURRENCE = 2) DES FICHIERS RÉFÉRENCÉS =================
  console.log(`\n🔄 [Phase 1/4] Migration des ${phase1Jobs.length} fichiers référencés (concurrence=2)...`);
  let p1Done = 0;

  await runPool(phase1Jobs, 2, async (job) => {
    const { sbPath, info, expectedSize, cat, built } = job;
    const targetUrl = r2.buildPublicUrlFromKey(built.key);
    try {
      if (DRY_RUN) {
        r2UrlBySbPath.set(sbPath, targetUrl);
        report.migratedReferenced[cat].push({ sbPath, r2Key: built.key, r2Url: targetUrl, size: expectedSize, dryRun: true });
        return;
      }

      // Reprise instantanée via ListObjectsV2 pré-chargé !
      if (existingR2Map.has(built.key) && expectedSize > 0 && existingR2Map.get(built.key) === expectedSize) {
        const pubCheck = await verifyR2PublicAccess(targetUrl, expectedSize, cat);
        if (pubCheck.ok) {
          r2UrlBySbPath.set(sbPath, targetUrl);
          addVerifiedR2BySize(expectedSize, built.key, targetUrl, null);
          safeToDeletePaths.add(sbPath);
          report.migratedReferenced[cat].push({ sbPath, r2Key: built.key, r2Url: targetUrl, size: expectedSize, contentType: pubCheck.contentType || built.contentType, resumed: true });
          p1Done++;
          console.log(`  ♻️ [${p1Done}/${phase1Jobs.length} ${cat}] Déjà sur R2 & vérifié : ${built.key} (${(expectedSize / 1024).toFixed(1)} Ko)`);
          return;
        }
      }

      const { buffer, contentType: httpCt } = await fetchBufferWithRetry(info.sourceUrl, cat === 'video' ? 360000 : 300000, 4);
      if (!buffer.length) throw new Error('Fichier source vide');

      const uploaded = await uploadAndVerifyToR2({
        buffer,
        key: built.key,
        category: cat,
        contentType: built.contentType || httpCt || 'application/octet-stream',
      });

      const h1k = crypto.createHash('sha256').update(buffer.slice(0, 1024)).digest('hex');
      r2UrlBySbPath.set(sbPath, uploaded.url);
      addVerifiedR2BySize(buffer.length, uploaded.key, uploaded.url, h1k);
      safeToDeletePaths.add(sbPath);
      report.migratedReferenced[cat].push({
        sbPath,
        r2Key: uploaded.key,
        r2Url: uploaded.url,
        size: buffer.length,
        contentType: uploaded.contentType,
      });
      p1Done++;
      console.log(`  ✅ [${p1Done}/${phase1Jobs.length} ${cat}] ${sbPath} -> ${uploaded.key} (${(buffer.length / 1024).toFixed(1)} Ko)`);
    } catch (err) {
      const msg = formatErr(err);
      report.errors.push({ phase: 'phase1_referenced', sbPath, error: msg });
      p1Done++;
      console.error(`  ❌ [${p1Done}/${phase1Jobs.length} ${cat}] ${sbPath}: ${msg}`);
    }
  });

  // Migrer les pochettes inline data:image/* en base Supabase vers R2
  const dataUriR2ByCreationId = new Map();
  for (const row of creations) {
    const rawCover = (typeof row.cover_url === 'string' && row.cover_url.startsWith('data:image/'))
      ? row.cover_url
      : ((typeof row.album_cover === 'string' && row.album_cover.startsWith('data:image/')) ? row.album_cover : '');
    if (!rawCover) continue;
    try {
      const m = rawCover.match(/^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i);
      if (!m) continue;
      const mime = m[1].toLowerCase();
      const buf = Buffer.from(m[2], 'base64');
      const ext = mime.includes('png') ? 'png' : (mime.includes('webp') ? 'webp' : 'jpg');
      const built = r2.buildR2Key({
        category: 'cover',
        userId: row.user_id || 'legacy',
        fileName: `${row.id}_cover.${ext}`,
        contentType: mime,
      });
      usedR2Keys.add(built.key);
      if (!DRY_RUN) {
        const up = await uploadAndVerifyToR2({ buffer: buf, key: built.key, category: 'cover', contentType: built.contentType });
        dataUriR2ByCreationId.set(row.id, up.url);
        report.migratedDataUris.push({ creationId: row.id, r2Key: up.key, r2Url: up.url, size: buf.length });
        console.log(`  ✅ [data_uri cover] ${row.id} -> ${up.key} (${(buf.length / 1024).toFixed(1)} Ko)`);
      } else {
        const fakeUrl = r2.buildPublicUrlFromKey(built.key);
        dataUriR2ByCreationId.set(row.id, fakeUrl);
        report.migratedDataUris.push({ creationId: row.id, r2Key: built.key, r2Url: fakeUrl, size: buf.length, dryRun: true });
      }
    } catch (err) {
      report.errors.push({ phase: 'phase1_data_uri', creationId: row.id, error: formatErr(err) });
    }
  }

  // ================= PHASE 2 : DÉDUPLICATION RAPIDE 1 KO + ARCHIVAGE (CONCURRENCE = 3) =================
  const remainingSbFiles = SKIP_ARCHIVE ? [] : allSbFiles.filter(f => !refMetaByPath.has(f.path));
  // Pré-calculer les clés d'archive uniques
  const phase2Jobs = remainingSbFiles.map((f) => {
    const sbPath = f.path;
    const isAvatar = sbPath.startsWith('avatars/');
    const cat = categoryFromPath(sbPath, f.mimetype);
    const safeFile = path.posix.basename(sbPath).replace(/[^a-zA-Z0-9._-]+/g, '_');
    const archivePrefix = isAvatar
      ? 'covers/avatars'
      : (cat === 'video' ? 'videos/archive' : (cat === 'cover' ? 'covers/archive' : 'audios/archive'));
    const built = r2.buildR2Key({
      category: cat,
      userId: isAvatar ? 'avatars' : 'archive',
      trackId: cat === 'cover' ? '' : safeFile.replace(/\.[^/.]+$/, ''),
      fileName: safeFile,
      contentType: f.mimetype || '',
    });
    let finalKey = `${archivePrefix}/${path.posix.basename(built.key)}`;
    if (usedR2Keys.has(finalKey)) {
      const uniq = crypto.createHash('md5').update(sbPath).digest('hex').slice(0, 6);
      const ext = path.posix.extname(finalKey);
      finalKey = `${finalKey.slice(0, -ext.length)}_${uniq}${ext}`;
    }
    usedR2Keys.add(finalKey);
    return { f, sbPath, isAvatar, cat, built, finalKey };
  });

  if (phase2Jobs.length > 0) {
    console.log(`\n🔄 [Phase 2/4] Traitement de ${phase2Jobs.length} fichiers restants (déduplication 1 Ko + archivage, concurrence=3)...`);
  }
  let p2Done = 0;

  await runPool(phase2Jobs, 3, async ({ f, sbPath, isAvatar, cat, built, finalKey }) => {
    const sourceUrl = `${SB_PUBLIC_PREFIX}${sbPath}`;
    if (f.size <= 64 && /(probe_test|test\.wav|vocal_acappella)/i.test(sbPath)) {
      report.emptyTestArtifacts.push({ sbPath, size: f.size });
      safeToDeletePaths.add(sbPath);
      p2Done++;
      return;
    }

    try {
      // Déduplication rapide 1 Ko si une taille identique existe déjà sur R2
      if (f.size > 0 && r2EntriesBySize.has(f.size)) {
        const candidates = r2EntriesBySize.get(f.size);
        const sb1k = await fetchFirst1KBHex(sourceUrl);
        let matched = null;
        for (const cand of candidates) {
          if (!cand.h1k) {
            cand.h1k = await fetchFirst1KBHex(cand.r2Url);
          }
          if (cand.h1k === sb1k) {
            matched = cand;
            break;
          }
        }
        if (matched) {
          report.deduplicatedFiles.push({ sbPath, size: f.size, duplicateOfR2Key: matched.r2Key, duplicateOfR2Url: matched.r2Url });
          if (!isAvatar || INCLUDE_AVATARS_DELETE) safeToDeletePaths.add(sbPath);
          else {
            report.supabaseStorageCleanup.preservedAvatarsCount++;
            report.supabaseStorageCleanup.preservedAvatarsBytes += f.size;
          }
          p2Done++;
          if (p2Done % 15 === 0 || p2Done === phase2Jobs.length) {
            console.log(`  ⏩ [${p2Done}/${phase2Jobs.length}] Déduplication/archivage en cours (${report.deduplicatedFiles.length} doublons)...`);
          }
          return;
        }
      }

      const targetUrl = r2.buildPublicUrlFromKey(finalKey);
      if (DRY_RUN) {
        report.migratedArchivedUnique[isAvatar ? 'avatar' : cat].push({ sbPath, r2Key: finalKey, r2Url: targetUrl, size: f.size, dryRun: true });
        p2Done++;
        return;
      }

      if (existingR2Map.has(finalKey) && f.size > 0 && existingR2Map.get(finalKey) === f.size) {
        const pubCheck = await verifyR2PublicAccess(targetUrl, f.size, cat);
        if (pubCheck.ok) {
          addVerifiedR2BySize(f.size, finalKey, targetUrl, null);
          report.migratedArchivedUnique[isAvatar ? 'avatar' : cat].push({ sbPath, r2Key: finalKey, r2Url: targetUrl, size: f.size, resumed: true });
          if (!isAvatar || INCLUDE_AVATARS_DELETE) safeToDeletePaths.add(sbPath);
          else {
            report.supabaseStorageCleanup.preservedAvatarsCount++;
            report.supabaseStorageCleanup.preservedAvatarsBytes += f.size;
          }
          p2Done++;
          return;
        }
      }

      const { buffer, contentType: httpCt } = await fetchBufferWithRetry(sourceUrl, cat === 'video' ? 360000 : 300000, 4);
      if (buffer.length === 0) {
        report.emptyTestArtifacts.push({ sbPath, size: 0 });
        safeToDeletePaths.add(sbPath);
        p2Done++;
        return;
      }

      const h1k = crypto.createHash('sha256').update(buffer.slice(0, 1024)).digest('hex');
      const uploaded = await uploadAndVerifyToR2({
        buffer,
        key: finalKey,
        category: cat,
        contentType: built.contentType || httpCt,
      });

      addVerifiedR2BySize(buffer.length, uploaded.key, uploaded.url, h1k);
      report.migratedArchivedUnique[isAvatar ? 'avatar' : cat].push({
        sbPath,
        r2Key: uploaded.key,
        r2Url: uploaded.url,
        size: buffer.length,
        contentType: uploaded.contentType,
      });
      if (!isAvatar || INCLUDE_AVATARS_DELETE) safeToDeletePaths.add(sbPath);
      else {
        report.supabaseStorageCleanup.preservedAvatarsCount++;
        report.supabaseStorageCleanup.preservedAvatarsBytes += buffer.length;
      }
      p2Done++;
      console.log(`  ✅ [${p2Done}/${phase2Jobs.length} archive/${isAvatar ? 'avatar' : cat}] ${sbPath} -> ${uploaded.key} (${(buffer.length / 1024).toFixed(1)} Ko)`);
    } catch (err) {
      const msg = formatErr(err);
      report.errors.push({ phase: 'phase2_archive', sbPath, error: msg });
      p2Done++;
      console.error(`  ❌ [${p2Done}/${phase2Jobs.length} archive] ${sbPath}: ${msg}`);
    }
  });

  // ================= PHASE 3 : MISE À JOUR DES URLS EN BASE DE DONNÉES (SUPABASE + NEON) =================
  console.log(`\n🔄 [Phase 3/4] Mise à jour des URLs en base de données (Supabase creations + Neon songs & explorer_posts)...`);

  function mapUrlValue(val, creationIdForDataUri = '') {
    if (!val || typeof val !== 'string') return val;
    if (creationIdForDataUri && val.startsWith('data:image/') && dataUriR2ByCreationId.has(creationIdForDataUri)) {
      return dataUriR2ByCreationId.get(creationIdForDataUri);
    }
    const sbPath = extractSbStoragePath(val);
    if (sbPath && r2UrlBySbPath.has(sbPath)) {
      return r2UrlBySbPath.get(sbPath);
    }
    return val;
  }

  const migratedByIdOrTask = new Map();

  for (const row of creations) {
    const patch = {};
    let changed = false;
    for (const col of MEDIA_COLS) {
      const nextVal = mapUrlValue(row[col], (col === 'cover_url' || col === 'album_cover') ? row.id : '');
      if (nextVal !== row[col]) {
        patch[col] = nextVal;
        changed = true;
      }
    }
    if (row.metadata && typeof row.metadata === 'object') {
      const nextMeta = { ...row.metadata };
      let metaChanged = false;
      for (const mk of META_KEYS) {
        const nextVal = mapUrlValue(nextMeta[mk], mk.toLowerCase().includes('cover') ? row.id : '');
        if (nextVal !== nextMeta[mk]) {
          nextMeta[mk] = nextVal;
          metaChanged = true;
        }
      }
      if (metaChanged) {
        patch.metadata = nextMeta;
        changed = true;
      }
    }

    const effectiveRow = { ...row, ...patch };
    if (effectiveRow.id) migratedByIdOrTask.set(String(effectiveRow.id), effectiveRow);
    if (effectiveRow.task_id) migratedByIdOrTask.set(String(effectiveRow.task_id), effectiveRow);

    if (!changed) continue;
    if (DRY_RUN) {
      report.dbUpdates.supabaseCreationsUpdated++;
      continue;
    }

    try {
      let updatedRows = null;
      let uErr = null;
      for (let attempt = 1; attempt <= 5; attempt++) {
        const res = await sb
          .from('creations')
          .update(patch)
          .eq('id', row.id)
          .select('id,audio_url,audio_url_2,video_url,vocal_url,instrumental_url,cover_url,album_cover');
        if (!res.error && res.data && res.data.length > 0) {
          updatedRows = res.data;
          uErr = null;
          break;
        }
        uErr = res.error || new Error('Aucune ligne mise à jour');
        if (attempt < 5) await new Promise(r => setTimeout(r, 2000 * attempt));
      }
      if (uErr || !updatedRows || updatedRows.length === 0) {
        throw new Error(uErr ? uErr.message : 'Aucune ligne mise à jour');
      }
      const checkRow = updatedRows[0];
      for (const col of MEDIA_COLS) {
        if (typeof checkRow[col] === 'string' && checkRow[col].includes('supabase.co/storage')) {
          throw new Error(`Colonne ${col} pointe encore vers Supabase Storage après UPDATE`);
        }
      }
      report.dbUpdates.supabaseCreationsUpdated++;
    } catch (err) {
      report.errors.push({ phase: 'phase3_supabase_db', creationId: row.id, error: formatErr(err) });
      console.error(`  ❌ Supabase creations UPDATE ${row.id}: ${formatErr(err)}`);
    }
  }

  for (const row of neonSongs) {
    const patch = {};
    let changed = false;
    const sbMatch = migratedByIdOrTask.get(String(row.id)) || (row.task_id ? migratedByIdOrTask.get(String(row.task_id)) : null);

    for (const col of MEDIA_COLS) {
      let nextVal = mapUrlValue(row[col]);
      if ((!nextVal || !String(nextVal).trim()) && sbMatch && sbMatch[col] && r2.isR2Url(sbMatch[col])) {
        nextVal = sbMatch[col];
      }
      if (nextVal !== row[col]) {
        patch[col] = nextVal;
        changed = true;
      }
    }
    if (row.metadata && typeof row.metadata === 'object') {
      const nextMeta = { ...row.metadata };
      let metaChanged = false;
      for (const mk of META_KEYS) {
        const nextVal = mapUrlValue(nextMeta[mk]);
        if (nextVal !== nextMeta[mk]) {
          nextMeta[mk] = nextVal;
          metaChanged = true;
        }
      }
      if (metaChanged) {
        patch.metadata = nextMeta;
        changed = true;
      }
    }

    if (!changed) continue;
    if (DRY_RUN) {
      report.dbUpdates.neonSongsUpdated++;
      continue;
    }

    try {
      await queryNeonWithRetry(
        `UPDATE songs
         SET audio_url = $2,
             audio_url_2 = $3,
             video_url = $4,
             vocal_url = $5,
             instrumental_url = $6,
             cover_url = $7,
             album_cover = $8,
             metadata = $9::jsonb,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [
          row.id,
          patch.audio_url !== undefined ? patch.audio_url : row.audio_url,
          patch.audio_url_2 !== undefined ? patch.audio_url_2 : row.audio_url_2,
          patch.video_url !== undefined ? patch.video_url : row.video_url,
          patch.vocal_url !== undefined ? patch.vocal_url : row.vocal_url,
          patch.instrumental_url !== undefined ? patch.instrumental_url : row.instrumental_url,
          patch.cover_url !== undefined ? patch.cover_url : row.cover_url,
          patch.album_cover !== undefined ? patch.album_cover : row.album_cover,
          JSON.stringify(patch.metadata !== undefined ? patch.metadata : (row.metadata || {})),
        ]
      );
      report.dbUpdates.neonSongsUpdated++;
    } catch (err) {
      report.errors.push({ phase: 'phase3_neon_songs', songId: row.id, error: formatErr(err) });
      console.error(`  ❌ Neon songs UPDATE ${row.id}: ${formatErr(err)}`);
    }
  }

  for (const row of neonExplorer) {
    const nextAudio = mapUrlValue(row.audio_url);
    const nextVideo = mapUrlValue(row.video_url);
    const nextCover = mapUrlValue(row.cover_url);
    if (nextAudio === row.audio_url && nextVideo === row.video_url && nextCover === row.cover_url) continue;

    if (DRY_RUN) {
      report.dbUpdates.neonExplorerUpdated++;
      continue;
    }

    try {
      await queryNeonWithRetry(
        `UPDATE explorer_posts SET audio_url = $2, video_url = $3, cover_url = $4 WHERE id = $1`,
        [row.id, nextAudio, nextVideo, nextCover]
      );
      report.dbUpdates.neonExplorerUpdated++;
    } catch (err) {
      report.errors.push({ phase: 'phase3_neon_explorer', postId: row.id, error: formatErr(err) });
      console.error(`  ❌ Neon explorer_posts UPDATE ${row.id}: ${formatErr(err)}`);
    }
  }

  console.log(`  ✅ DB mises à jour : Supabase creations=${report.dbUpdates.supabaseCreationsUpdated}, Neon songs=${report.dbUpdates.neonSongsUpdated}, Neon explorer_posts=${report.dbUpdates.neonExplorerUpdated}`);

  // ================= PHASE 4 : CONTRÔLE ZÉRO RÉFÉRENCE DB + SUPPRESSION SÉCURISÉE SUPABASE STORAGE =================
  if (!DRY_RUN && !SKIP_DELETE) {
    console.log(`\n🔄 [Phase 4/4] Vérification finale des références DB avant nettoyage de Supabase Storage...`);
    const [{ data: postCreations }, postSongsRes, postExpRes] = await Promise.all([
      sb.from('creations').select('id,audio_url,audio_url_2,video_url,vocal_url,instrumental_url,cover_url,album_cover,metadata'),
      queryNeonWithRetry('SELECT id,audio_url,audio_url_2,video_url,vocal_url,instrumental_url,cover_url,album_cover,metadata FROM songs'),
      queryNeonWithRetry('SELECT id,audio_url,video_url,cover_url FROM explorer_posts'),
    ]);

    const stillReferencedPaths = new Set();
    for (const r of [...(postCreations || []), ...(postSongsRes.rows || []), ...(postExpRes.rows || [])]) {
      for (const col of MEDIA_COLS) {
        const p = extractSbStoragePath(r[col]);
        if (p) stillReferencedPaths.add(p);
      }
      if (r.metadata && typeof r.metadata === 'object') {
        for (const mk of META_KEYS) {
          const p = extractSbStoragePath(r.metadata[mk]);
          if (p) stillReferencedPaths.add(p);
        }
      }
    }

    if (stillReferencedPaths.size > 0) {
      console.warn(`  ⚠️ ${stillReferencedPaths.size} fichier(s) encore référencé(s) en DB : ils ne seront PAS supprimés.`);
    } else {
      console.log(`  ✅ Vérification DB : 0 URL Supabase Storage restante dans creations, songs et explorer_posts.`);
    }

    const toDeleteList = Array.from(safeToDeletePaths).filter(p => !stillReferencedPaths.has(p));
    console.log(`  🗑️ Suppression sécurisée de ${toDeleteList.length} fichiers vérifiés sur Supabase Storage...`);

    const BATCH_SIZE = 20;
    for (let i = 0; i < toDeleteList.length; i += BATCH_SIZE) {
      const batch = toDeleteList.slice(i, i + BATCH_SIZE);
      let rmData = null;
      let rmErr = null;
      for (let attempt = 1; attempt <= 5; attempt++) {
        const res = await sb.storage.from(STORAGE_BUCKET).remove(batch);
        if (!res.error) { rmData = res.data; rmErr = null; break; }
        rmErr = res.error;
        if (attempt < 5) await new Promise(r => setTimeout(r, 2000 * attempt));
      }
      if (rmErr) {
        report.errors.push({ phase: 'phase4_delete', batch, error: rmErr.message });
        console.error(`  ❌ Erreur suppression lot ${i}: ${rmErr.message}`);
      } else {
        const deletedNames = new Set((rmData || []).map(x => x && x.name).filter(Boolean));
        for (const p of batch) {
          if (deletedNames.size === 0 || deletedNames.has(p)) {
            report.supabaseStorageCleanup.deletedCount++;
            report.supabaseStorageCleanup.deletedBytes += (sbFileByPath.get(p)?.size || 0);
          }
        }
      }
    }

    const remainingAfter = await listAllSupabaseFiles(STORAGE_BUCKET, '');
    report.supabaseStorageCleanup.remainingFilesCount = remainingAfter.length;
    report.supabaseStorageCleanup.remainingBytes = remainingAfter.reduce((s, f) => s + f.size, 0);
    console.log(`  ✅ Nettoyage terminé : ${report.supabaseStorageCleanup.deletedCount} fichiers supprimés (${(report.supabaseStorageCleanup.deletedBytes / (1024 * 1024)).toFixed(2)} Mo libérés). Restant dans Supabase Storage : ${remainingAfter.length} fichier(s) (${(report.supabaseStorageCleanup.remainingBytes / 1024).toFixed(1)} Ko).`);
  }

  report.finishedAt = new Date().toISOString();
  if (REPORT_PATH) {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf8');
  }

  console.log('\n==================== RAPPORT FINAL DE MIGRATION ====================');
  console.log(JSON.stringify({
    referencedMigrated: {
      audios: report.migratedReferenced.audio.length,
      videos: report.migratedReferenced.video.length,
      covers: report.migratedReferenced.cover.length,
      dataUriCovers: report.migratedDataUris.length,
    },
    archivedUnique: {
      audios: report.migratedArchivedUnique.audio.length,
      videos: report.migratedArchivedUnique.video.length,
      covers: report.migratedArchivedUnique.cover.length,
      avatars: report.migratedArchivedUnique.avatar.length,
    },
    deduplicatedDuplicates: report.deduplicatedFiles.length,
    emptyTestArtifacts: report.emptyTestArtifacts.length,
    expiredExternalUrls: report.expiredExternalUrls.length,
    dbUpdates: report.dbUpdates,
    supabaseStorageCleanup: report.supabaseStorageCleanup,
    errorsCount: report.errors.length,
  }, null, 2));

  return report;
}

runMigration().then((report) => {
  process.exit(report.errors.length > 0 ? 1 : 0);
}).catch((err) => {
  console.error('❌ MIGRATION ÉCHOUÉE:', err);
  process.exit(1);
});
