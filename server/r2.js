const crypto = require('crypto');
const https = require('https');
const path = require('path');
const dotenv = require('dotenv');
const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  GetBucketCorsCommand,
  PutBucketCorsCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { NodeHttpHandler } = require('@smithy/node-http-handler');

const r2HttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16, family: 4 });

dotenv.config({ path: path.join(__dirname, '..', '.env') });
dotenv.config({ path: path.join(__dirname, '.env') });

const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const MAX_COVER_BYTES = 10 * 1024 * 1024;   // 10 Mo
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;   // 50 Mo
const MAX_VIDEO_BYTES = 120 * 1024 * 1024;  // 120 Mo

const MIME_BY_EXT = {
  mp3: 'audio/mpeg',
  mpeg: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
  webm: 'audio/webm',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

const EXT_BY_MIME = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/webm': 'webm',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

function parseR2AccountId(rawValue) {
  const val = String(rawValue || '').trim();
  if (!val) return '';
  // Accepte soit l'Account ID brut (32 hex) soit l'URL S3 complète https://<id>.r2.cloudflarestorage.com[/bucket]
  const hostMatch = val.match(/^https?:\/\/([a-z0-9-]+)\.r2\.cloudflarestorage\.com/i);
  if (hostMatch && hostMatch[1]) {
    return hostMatch[1].trim();
  }
  const cleaned = val.replace(/^https?:\/\//i, '').split('/')[0].split('.')[0].trim();
  return cleaned;
}

function getR2Config() {
  const rawAccount = (process.env.R2_ACCOUNT_ID || '').trim();
  const accountId = parseR2AccountId(rawAccount);
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucketName = (process.env.R2_BUCKET_NAME || 'nzembo-media').trim();
  const publicUrl = (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const endpoint = accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '';

  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicUrl,
    endpoint,
    configured: Boolean(accountId && accessKeyId && secretAccessKey && bucketName && publicUrl),
  };
}

function isR2Configured() {
  return getR2Config().configured;
}

let cachedClient = null;
let cachedClientKey = '';

function getR2Client() {
  const cfg = getR2Config();
  if (!cfg.configured) {
    throw new Error('Cloudflare R2 non configuré (variables R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, R2_PUBLIC_URL requises).');
  }
  const key = `${cfg.endpoint}|${cfg.accessKeyId}|${cfg.bucketName}`;
  if (cachedClient && cachedClientKey === key) {
    return cachedClient;
  }
  cachedClient = new S3Client({
    region: 'auto',
    endpoint: cfg.endpoint,
    maxAttempts: 4,
    requestHandler: new NodeHttpHandler({
      httpsAgent: r2HttpsAgent,
      connectionTimeout: 15000,
      requestTimeout: 180000,
    }),
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  cachedClientKey = key;
  return cachedClient;
}

function sanitizeSegment(raw, fallback = 'item', maxLen = 96) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.{2,}/g, '.')
    .replace(/^_+|_+$/g, '');
  return (cleaned || fallback).slice(0, maxLen);
}

function normalizeCategory(rawCategory = 'audio') {
  const c = String(rawCategory || 'audio').trim().toLowerCase();
  if (c === 'video' || c === 'videos' || c === 'mp4') return 'video';
  if (c === 'cover' || c === 'covers' || c === 'image' || c === 'images' || c === 'avatar' || c === 'avatars') return 'cover';
  return 'audio';
}

function extractExtension(fileNameOrUrl = '') {
  const clean = String(fileNameOrUrl || '').split('?')[0].split('#')[0];
  const m = clean.match(/\.([a-zA-Z0-9]{2,5})$/);
  return m ? m[1].toLowerCase() : '';
}

function resolveContentTypeAndExt({ category = 'audio', fileName = '', sourceUrl = '', contentType = '' }) {
  const cat = normalizeCategory(category);
  const rawMime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const extFromName = extractExtension(fileName);
  const extFromUrl = extractExtension(sourceUrl);

  let ext = '';
  if (extFromName && MIME_BY_EXT[extFromName]) {
    ext = extFromName;
  } else if (rawMime && EXT_BY_MIME[rawMime]) {
    ext = EXT_BY_MIME[rawMime];
  } else if (extFromUrl && MIME_BY_EXT[extFromUrl]) {
    ext = extFromUrl;
  } else {
    ext = cat === 'video' ? 'mp4' : (cat === 'cover' ? 'jpg' : 'mp3');
  }

  // Harmoniser la catégorie si l'extension ou le MIME est générique (application/octet-stream)
  let mime = (rawMime && EXT_BY_MIME[rawMime]) ? rawMime : (MIME_BY_EXT[ext] || '');
  if (!mime) {
    mime = cat === 'video' ? 'video/mp4' : (cat === 'cover' ? 'image/jpeg' : 'audio/mpeg');
  }
  if (mime === 'audio/mp3') mime = 'audio/mpeg';
  if (mime === 'audio/x-wav' || mime === 'audio/wave') mime = 'audio/wav';
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (ext === 'jpeg') ext = 'jpg';

  return { category: cat, contentType: mime, ext };
}

function buildR2Key({ category = 'audio', userId = 'anonymous', trackId = '', fileName = '', sourceUrl = '', contentType = '' }) {
  const resolved = resolveContentTypeAndExt({ category, fileName, sourceUrl, contentType });
  const safeUser = sanitizeSegment(userId || 'anonymous', 'anonymous', 80);

  if (resolved.category === 'video') {
    const baseTrack = sanitizeSegment(
      (trackId || (fileName ? fileName.replace(/\.[^/.]+$/, '') : '') || `video_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`),
      `video_${Date.now()}`,
      100
    );
    const key = `videos/${safeUser}/${baseTrack}.mp4`;
    return { key, contentType: 'video/mp4', ext: 'mp4', category: 'video' };
  }

  if (resolved.category === 'cover') {
    const rawBase = fileName
      ? fileName.replace(/\.[^/.]+$/, '')
      : (trackId ? `${trackId}_cover` : `cover_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
    const safeBase = sanitizeSegment(rawBase, `cover_${Date.now()}`, 96);
    const ext = ['jpg', 'png', 'webp'].includes(resolved.ext) ? resolved.ext : 'jpg';
    const finalMime = MIME_BY_EXT[ext] || 'image/jpeg';
    const key = `covers/${safeUser}/${safeBase}.${ext}`;
    return { key, contentType: finalMime, ext, category: 'cover' };
  }

  // audio : audios/{user_id}/{track_id}.mp3 (ou .wav / .m4a / .ogg)
  const audioExt = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'webm'].includes(resolved.ext) ? resolved.ext : 'mp3';
  const baseTrack = sanitizeSegment(
    (trackId || (fileName ? fileName.replace(/\.[^/.]+$/, '') : '') || `track_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`),
    `track_${Date.now()}`,
    100
  );
  const key = `audios/${safeUser}/${baseTrack}.${audioExt}`;
  return { key, contentType: MIME_BY_EXT[audioExt] || 'audio/mpeg', ext: audioExt, category: 'audio' };
}

function buildPublicUrlFromKey(key) {
  const cfg = getR2Config();
  const cleanKey = String(key || '').replace(/^\/+/, '');
  if (!cfg.publicUrl || !cleanKey) return '';
  return `${cfg.publicUrl}/${cleanKey}`;
}

function isR2Url(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url || !/^https?:\/\//i.test(url)) return false;
  const cfg = getR2Config();
  if (cfg.publicUrl && url.toLowerCase().startsWith(cfg.publicUrl.toLowerCase() + '/')) {
    return true;
  }
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (cfg.publicUrl) {
      const pubHost = new URL(cfg.publicUrl).hostname.toLowerCase();
      if (host === pubHost) return true;
    }
    if (cfg.accountId && host === `${cfg.accountId.toLowerCase()}.r2.cloudflarestorage.com`) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function extractR2KeyFromUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!url || !/^https?:\/\//i.test(url)) return null;
  if (!isR2Url(url)) return null;

  const cfg = getR2Config();
  try {
    const u = new URL(url);
    let key = decodeURIComponent(u.pathname || '').replace(/^\/+/, '');
    // Si l'URL est de la forme https://<account>.r2.cloudflarestorage.com/<bucket>/<key>
    if (cfg.bucketName && u.hostname.toLowerCase().endsWith('.r2.cloudflarestorage.com')) {
      const prefix = `${cfg.bucketName}/`;
      if (key.startsWith(prefix)) {
        key = key.slice(prefix.length);
      }
    }
    if (!key || key.includes('..')) return null;
    if (!/^(audios|videos|covers|avatars|media|uploads)\//i.test(key)) return null;
    return key;
  } catch {
    return null;
  }
}

function isSafeRemoteMediaUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = (u.hostname || '').toLowerCase();
    if (!host) return false;
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getMaxBytesForCategory(category) {
  const cat = normalizeCategory(category);
  if (cat === 'video') return MAX_VIDEO_BYTES;
  if (cat === 'cover') return MAX_COVER_BYTES;
  return MAX_AUDIO_BYTES;
}

async function uploadBufferToR2({ buffer, key, category = 'audio', userId = 'anonymous', trackId = '', fileName = '', contentType = '', cacheControl = IMMUTABLE_CACHE_CONTROL }) {
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Contenu média vide ou invalide.');
  }
  const cfg = getR2Config();
  const client = getR2Client();

  let finalKey = key;
  let finalMime = contentType;
  let finalCategory = normalizeCategory(category);

  if (!finalKey) {
    const built = buildR2Key({ category: finalCategory, userId, trackId, fileName, contentType });
    finalKey = built.key;
    finalMime = built.contentType;
    finalCategory = built.category;
  } else if (!finalMime) {
    finalMime = resolveContentTypeAndExt({ category: finalCategory, fileName: finalKey }).contentType;
  }

  const maxBytes = getMaxBytesForCategory(finalCategory);
  if (buffer.length > maxBytes) {
    throw new Error(`Fichier trop volumineux (${Math.round(buffer.length / (1024 * 1024))} Mo, max ${Math.round(maxBytes / (1024 * 1024))} Mo).`);
  }

  await client.send(new PutObjectCommand({
    Bucket: cfg.bucketName,
    Key: finalKey,
    Body: buffer,
    ContentType: finalMime,
    CacheControl: cacheControl || IMMUTABLE_CACHE_CONTROL,
  }));

  const publicUrl = buildPublicUrlFromKey(finalKey);
  return {
    success: true,
    key: finalKey,
    url: publicUrl,
    publicUrl,
    contentType: finalMime,
    cacheControl: cacheControl || IMMUTABLE_CACHE_CONTROL,
    size: buffer.length,
  };
}

async function uploadBase64ToR2({ base64Data, category = 'audio', userId = 'anonymous', trackId = '', fileName = '', contentType = '' }) {
  const raw = String(base64Data || '').trim();
  if (!raw) throw new Error('Données base64 manquantes.');

  let detectedMime = contentType;
  let payloadB64 = raw;
  const dataUriMatch = raw.match(/^data:([^;]+);base64,(.+)$/i);
  if (dataUriMatch) {
    if (!detectedMime) detectedMime = dataUriMatch[1].trim();
    payloadB64 = dataUriMatch[2];
  }

  const buffer = Buffer.from(payloadB64, 'base64');
  if (!buffer.length) throw new Error('Décodage base64 vide.');

  return await uploadBufferToR2({
    buffer,
    category,
    userId,
    trackId,
    fileName,
    contentType: detectedMime,
  });
}

async function mirrorRemoteUrlToR2({ sourceUrl, category = 'audio', userId = 'anonymous', trackId = '', fileName = '' }) {
  const cleanUrl = String(sourceUrl || '').trim();
  if (!cleanUrl) throw new Error('sourceUrl requis.');

  // Déjà hébergé sur Cloudflare R2 : aucune duplication inutile
  if (isR2Url(cleanUrl)) {
    const existingKey = extractR2KeyFromUrl(cleanUrl);
    return {
      success: true,
      alreadyInR2: true,
      key: existingKey,
      url: cleanUrl,
      publicUrl: cleanUrl,
    };
  }

  if (!isSafeRemoteMediaUrl(cleanUrl)) {
    throw new Error('URL source non autorisée pour le miroir média.');
  }

  const cat = normalizeCategory(category);
  const timeoutMs = cat === 'video' ? 60000 : 35000;
  const resp = await fetch(cleanUrl, {
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!resp.ok) {
    throw new Error(`Impossible de télécharger le média source (HTTP ${resp.status}).`);
  }

  const remoteContentType = resp.headers.get('content-type') || '';
  const arrayBuf = await resp.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);
  if (!buffer.length) {
    throw new Error('Fichier média distant vide.');
  }

  const built = buildR2Key({
    category: cat,
    userId,
    trackId,
    fileName,
    sourceUrl: cleanUrl,
    contentType: remoteContentType,
  });

  const uploaded = await uploadBufferToR2({
    buffer,
    key: built.key,
    category: built.category,
    contentType: built.contentType,
  });

  return {
    ...uploaded,
    alreadyInR2: false,
  };
}

async function createPresignedUploadUrl({ category = 'audio', userId = 'anonymous', trackId = '', fileName = '', contentType = '', expiresIn = 300 }) {
  const cfg = getR2Config();
  const client = getR2Client();

  const built = buildR2Key({ category, userId, trackId, fileName, contentType });
  const command = new PutObjectCommand({
    Bucket: cfg.bucketName,
    Key: built.key,
    ContentType: built.contentType,
    CacheControl: IMMUTABLE_CACHE_CONTROL,
  });

  const safeExpires = Math.max(60, Math.min(900, parseInt(expiresIn, 10) || 300));
  const uploadUrl = await getSignedUrl(client, command, { expiresIn: safeExpires });
  const publicUrl = buildPublicUrlFromKey(built.key);

  return {
    success: true,
    uploadUrl,
    publicUrl,
    url: publicUrl,
    key: built.key,
    contentType: built.contentType,
    cacheControl: IMMUTABLE_CACHE_CONTROL,
    expiresIn: safeExpires,
  };
}

async function deleteR2ObjectByKey(key) {
  const cleanKey = String(key || '').replace(/^\/+/, '').trim();
  if (!cleanKey || cleanKey.includes('..') || !/^(audios|videos|covers|avatars|media|uploads)\//i.test(cleanKey)) {
    return false;
  }
  const cfg = getR2Config();
  if (!cfg.configured) return false;
  const client = getR2Client();
  await client.send(new DeleteObjectCommand({
    Bucket: cfg.bucketName,
    Key: cleanKey,
  }));
  return true;
}

async function deleteR2ObjectsByKeys(keys = []) {
  const uniqueKeys = Array.from(
    new Set(
      (Array.isArray(keys) ? keys : [])
        .map(k => String(k || '').replace(/^\/+/, '').trim())
        .filter(k => k && !k.includes('..') && /^(audios|videos|covers|avatars|media|uploads)\//i.test(k))
    )
  );
  if (uniqueKeys.length === 0) return { deletedKeys: [], errors: [] };

  const cfg = getR2Config();
  if (!cfg.configured) return { deletedKeys: [], errors: ['R2 non configuré'] };
  const client = getR2Client();

  const deletedKeys = [];
  const errors = [];

  try {
    if (uniqueKeys.length === 1) {
      await client.send(new DeleteObjectCommand({
        Bucket: cfg.bucketName,
        Key: uniqueKeys[0],
      }));
      deletedKeys.push(uniqueKeys[0]);
    } else {
      const resp = await client.send(new DeleteObjectsCommand({
        Bucket: cfg.bucketName,
        Delete: {
          Objects: uniqueKeys.map(Key => ({ Key })),
          Quiet: false,
        },
      }));
      if (Array.isArray(resp.Deleted)) {
        for (const d of resp.Deleted) {
          if (d && d.Key) deletedKeys.push(d.Key);
        }
      } else {
        deletedKeys.push(...uniqueKeys);
      }
      if (Array.isArray(resp.Errors) && resp.Errors.length > 0) {
        for (const e of resp.Errors) {
          errors.push(`${e.Key || '?'}: ${e.Message || e.Code || 'delete error'}`);
        }
      }
    }
  } catch (err) {
    // Fallback suppression unitaire
    for (const k of uniqueKeys) {
      try {
        await deleteR2ObjectByKey(k);
        deletedKeys.push(k);
      } catch (singleErr) {
        errors.push(`${k}: ${singleErr.message}`);
      }
    }
  }

  return { deletedKeys, errors };
}

async function deleteR2MediaUrls(urls = []) {
  const keys = (Array.isArray(urls) ? urls : [])
    .map(u => extractR2KeyFromUrl(u))
    .filter(Boolean);
  return await deleteR2ObjectsByKeys(keys);
}

function extractMediaUrlsFromRecord(record) {
  if (!record || typeof record !== 'object') return [];
  const urls = [];
  const directFields = [
    'audio_url', 'audioUrl',
    'audio_url_2', 'audioUrl2',
    'video_url', 'videoUrl', 'rawVideoUrl',
    'vocal_url', 'vocalUrl',
    'instrumental_url', 'instrumentalUrl',
    'cover_url', 'coverUrl', 'cover',
    'album_cover', 'albumCover',
    'custom_cover_url', 'customCoverUrl',
  ];
  for (const field of directFields) {
    if (typeof record[field] === 'string' && record[field].trim()) {
      urls.push(record[field].trim());
    }
  }
  const meta = (record.metadata && typeof record.metadata === 'object') ? record.metadata : null;
  if (meta) {
    for (const field of [
      'customCoverUrl', 'custom_cover_url',
      'coverUrl', 'cover_url', 'cover',
      'albumCover', 'album_cover',
      'audioUrl', 'audio_url',
      'audioUrl2', 'audio_url_2',
      'videoUrl', 'video_url', 'rawVideoUrl',
      'vocalUrl', 'vocal_url',
      'instrumentalUrl', 'instrumental_url',
    ]) {
      if (typeof meta[field] === 'string' && meta[field].trim()) {
        urls.push(meta[field].trim());
      }
    }
  }
  return Array.from(new Set(urls));
}

async function headR2Object(key) {
  const cfg = getR2Config();
  const client = getR2Client();
  return await client.send(new HeadObjectCommand({
    Bucket: cfg.bucketName,
    Key: key,
  }));
}

async function getR2BucketCors() {
  const cfg = getR2Config();
  const client = getR2Client();
  try {
    const res = await client.send(new GetBucketCorsCommand({ Bucket: cfg.bucketName }));
    return res.CORSRules || [];
  } catch (err) {
    if (err && (err.name === 'NoSuchCORSConfiguration' || err.$metadata?.httpStatusCode === 404)) {
      return [];
    }
    throw err;
  }
}

async function configureR2BucketCors() {
  const cfg = getR2Config();
  const client = getR2Client();
  const corsRules = [
    {
      ID: 'nzembo-public-media-read',
      AllowedOrigins: ['*'],
      AllowedMethods: ['GET', 'HEAD'],
      AllowedHeaders: ['*'],
      ExposeHeaders: ['ETag', 'Content-Length', 'Content-Type', 'Content-Range', 'Accept-Ranges', 'Cache-Control'],
      MaxAgeSeconds: 86400,
    },
    {
      ID: 'nzembo-presigned-uploads',
      AllowedOrigins: [
        'https://app.nzembo.net',
        'https://nzembo.net',
        'https://www.nzembo.net',
        'https://admin.nzembo.net',
        'http://localhost:3000',
        'http://localhost:3001',
        'http://localhost:3002',
        'http://127.0.0.1:3000',
        'http://127.0.0.1:3001',
        'http://127.0.0.1:3002',
      ],
      AllowedMethods: ['GET', 'HEAD', 'PUT'],
      AllowedHeaders: ['Content-Type', 'Cache-Control', 'x-amz-*', 'Authorization', 'Range'],
      ExposeHeaders: ['ETag', 'Content-Length', 'Content-Type', 'Content-Range', 'Accept-Ranges'],
      MaxAgeSeconds: 3600,
    },
  ];
  await client.send(new PutBucketCorsCommand({
    Bucket: cfg.bucketName,
    CORSConfiguration: { CORSRules: corsRules },
  }));
  return corsRules;
}

module.exports = {
  IMMUTABLE_CACHE_CONTROL,
  parseR2AccountId,
  getR2Config,
  isR2Configured,
  getR2Client,
  buildR2Key,
  buildPublicUrlFromKey,
  isR2Url,
  extractR2KeyFromUrl,
  isSafeRemoteMediaUrl,
  uploadBufferToR2,
  uploadBase64ToR2,
  mirrorRemoteUrlToR2,
  createPresignedUploadUrl,
  deleteR2ObjectByKey,
  deleteR2ObjectsByKeys,
  deleteR2MediaUrls,
  extractMediaUrlsFromRecord,
  headR2Object,
  getR2BucketCors,
  configureR2BucketCors,
};
