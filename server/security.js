const crypto = require('crypto');

let _argon2Pkg = null;
try {
  const pkg = require('argon2');
  if (pkg && typeof pkg.hash === 'function' && typeof pkg.verify === 'function') {
    _argon2Pkg = pkg;
  }
} catch {}

// ======================= 1. VALIDATION STRICTE DES MOTS DE PASSE =======================
const WEAK_PASSWORD_EXACT = new Set([
  '000', '0000', '00000', '000000', '0000000', '00000000', '000000000', '0000000000',
  '111', '1111', '111111', '11111111', '222222', '22222222', '333333', '444444',
  '555555', '666666', '777777', '888888', '999999', '99999999',
  '123', '1234', '12345', '123456', '1234567', '12345678', '123456789', '1234567890',
  '012345', '0123456', '01234567', '012345678', '0123456789',
  '987654', '9876543', '98765432', '987654321', '9876543210',
  '123123', '12341234', '123456123', '112233', '11223344', '654321', '6543210',
  'password', 'password1', 'password12', 'password123', 'password1234', 'passw0rd', 'p@ssword', 'p@ssw0rd',
  'motdepasse', 'motdepasse1', 'motdepasse123', 'motdepasse2024', 'motdepasse2025', 'motdepasse2026',
  'mot de passe', 'monmotdepasse', 'mon mot de passe',
  'azerty', 'azerty1', 'azerty12', 'azerty123', 'azerty1234', 'azertyui', 'azertyuiop',
  'qwerty', 'qwerty1', 'qwerty12', 'qwerty123', 'qwerty1234', 'qwertyui', 'qwertyuiop',
  'qsdfgh', 'qsdfghjk', 'qsdfghjklm', 'asdfgh', 'asdfghjk', 'asdfghjkl', 'wxcvbn', 'zxcvbn', 'zxcvbnm',
  'abcdef', 'abcdefg', 'abcdefgh', 'abcdefghi', 'abcdefghij', 'abc123', 'abc12345', 'abc123456',
  'admin', 'admin123', 'admin1234', 'administrator', 'administrateur', 'root', 'toor',
  'nzembo', 'nzembo123', 'nzembo2024', 'nzembo2025', 'nzembo2026',
  'welcome', 'welcome1', 'welcome123', 'bonjour', 'bonjour123', 'salut', 'salut123',
  'iloveyou', 'jetaime', 'letmein', 'football', 'dragon', 'monkey', 'master', 'test', 'test123', 'test1234', 'demo', 'demo1234',
]);

const WEAK_ROOT_WORDS = [
  'password', 'passw0rd', 'motdepasse', 'azerty', 'qwerty', 'admin', 'nzembo',
  'bonjour', 'welcome', 'abcdef', 'iloveyou', 'letmein', '123456', '000000',
];

const KEYBOARD_ROWS = [
  'azertyuiopqsdfghjklmwxcvbn',
  'qwertyuiopasdfghjklzxcvbnm',
  '01234567890',
  '09876543210',
  'abcdefghijklmnopqrstuvwxyz',
  'zyxwvutsrqponmlkjihgfedcba',
];

function isSequentialString(str) {
  if (!str || str.length < 4) return false;
  let asc = true;
  let desc = true;
  for (let i = 1; i < str.length; i++) {
    const diff = str.charCodeAt(i) - str.charCodeAt(i - 1);
    if (diff !== 1) asc = false;
    if (diff !== -1) desc = false;
  }
  return asc || desc;
}

function validatePasswordStrength(rawPassword) {
  if (typeof rawPassword !== 'string' || rawPassword.length === 0) {
    return { valid: false, error: 'Renseigne un mot de passe.' };
  }
  // Autoriser les espaces et les caractères spéciaux, mais refuser un mot de passe composé uniquement d'espaces
  if (rawPassword.trim().length === 0) {
    return { valid: false, error: 'Le mot de passe ne peut pas contenir uniquement des espaces.' };
  }

  const lower = rawPassword.toLowerCase();
  const compact = lower.replace(/[\s._-]+/g, '');
  const alnumOnly = lower.replace(/[^a-z0-9]/g, '');

  // Bloquer explicitement les mots de passe faibles ou évidents (avant même la longueur min. pour message précis)
  if (WEAK_PASSWORD_EXACT.has(lower.trim()) || WEAK_PASSWORD_EXACT.has(compact) || WEAK_PASSWORD_EXACT.has(alnumOnly)) {
    return {
      valid: false,
      error: 'Ce mot de passe est trop simple ou trop courant. Choisis un mot de passe plus robuste (lettres, chiffres, espaces ou caractères spéciaux).',
    };
  }

  if (rawPassword.length < 8) {
    return {
      valid: false,
      error: 'Le mot de passe doit contenir au moins 8 caractères (espaces et caractères spéciaux autorisés).',
    };
  }

  // Aucune limite maximale trop courte : autoriser les phrases de passe longues (jusqu'à 512 caractères)
  if (rawPassword.length > 512) {
    return {
      valid: false,
      error: 'Le mot de passe dépasse la taille maximale autorisée (512 caractères).',
    };
  }

  // Bloquer la répétition d'un seul caractère (ex: "aaaaaaaa", "00000000", "!!!!!!!!")
  if (/^(.)\1+$/.test(compact) || new Set(compact.split('')).size <= 2) {
    return {
      valid: false,
      error: 'Ce mot de passe est trop répétitif. Utilise une combinaison plus variée.',
    };
  }

  // Bloquer les suites purement croissantes / décroissantes (ex: 12345678, 87654321, abcdefgh)
  if (isSequentialString(compact) || (alnumOnly.length >= 6 && isSequentialString(alnumOnly))) {
    return {
      valid: false,
      error: 'Les suites évidentes (comme 12345678 ou abcdefgh) sont interdites. Choisis un mot de passe plus sûr.',
    };
  }

  // Bloquer les suites de clavier (azertyuiop, qwertyuiop, etc.)
  if (compact.length >= 6 && KEYBOARD_ROWS.some((row) => row.includes(compact))) {
    return {
      valid: false,
      error: 'Ce mot de passe suit une suite de clavier trop prévisible. Choisis une combinaison plus robuste.',
    };
  }

  // Bloquer un mot faible évident simplement suivi ou précédé de quelques chiffres (ex: password2026, azerty123)
  for (const w of WEAK_ROOT_WORDS) {
    if (compact === w) {
      return { valid: false, error: 'Ce mot de passe est trop évident. Choisis un mot de passe plus complexe.' };
    }
    const reSuffix = new RegExp(`^\\d{0,4}${w}\\d{0,4}[!?.@#*$]?$`, 'i');
    if (reSuffix.test(compact)) {
      return { valid: false, error: 'Ce mot de passe repose sur un mot trop courant. Utilise une phrase ou une combinaison plus originale.' };
    }
  }

  return { valid: true, error: '' };
}

// ======================= 2. HACHAGE ARGON2ID (RFC 9106) =======================
const ARGON2_MEMORY_KIB = 65536; // 64 MiB
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 1;
const ARGON2_TAG_LEN = 32;

function toB64NoPad(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '');
}

function fromB64NoPad(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, 'base64');
}

async function hashPasswordArgon2(plainPassword) {
  const pwd = String(plainPassword || '');
  if (!pwd) throw new Error('Mot de passe vide.');

  // 1. Utiliser le module argon2 natif si disponible
  if (_argon2Pkg) {
    try {
      return await _argon2Pkg.hash(pwd, {
        type: _argon2Pkg.argon2id,
        memoryCost: ARGON2_MEMORY_KIB,
        timeCost: ARGON2_PASSES,
        parallelism: ARGON2_PARALLELISM,
        hashLength: ARGON2_TAG_LEN,
      });
    } catch {}
  }

  // 2. Utiliser crypto.argon2 natif intégré à Node.js 24+ (OpenSSL 3.5 Argon2id — format PHC standard)
  if (typeof crypto.argon2 === 'function') {
    const salt = crypto.randomBytes(16);
    const derived = await new Promise((resolve, reject) => {
      crypto.argon2(
        'argon2id',
        {
          message: Buffer.from(pwd, 'utf8'),
          nonce: salt,
          parallelism: ARGON2_PARALLELISM,
          tagLength: ARGON2_TAG_LEN,
          memory: ARGON2_MEMORY_KIB,
          passes: ARGON2_PASSES,
        },
        (err, buf) => (err ? reject(err) : resolve(buf))
      );
    });
    return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${toB64NoPad(salt)}$${toB64NoPad(derived)}`;
  }

  // 3. Repli ultime scrypt uniquement pour environnements Node < 24 sans binaire argon2
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(pwd, salt, 32, { N: 16384, r: 8, p: 1 });
  return `$scrypt$n=16384,r=8,p=1$${toB64NoPad(salt)}$${toB64NoPad(derived)}`;
}

async function verifyPasswordArgon2(plainPassword, storedHash) {
  const pwd = String(plainPassword || '');
  const hash = String(storedHash || '').trim();
  if (!pwd || !hash) return false;

  if (hash.startsWith('$argon2')) {
    if (_argon2Pkg) {
      try {
        return await _argon2Pkg.verify(hash, pwd);
      } catch {}
    }
    if (typeof crypto.argon2 === 'function') {
      const m = hash.match(/^\$(argon2id|argon2i|argon2d)(?:\$v=\d+)?\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/);
      if (!m) return false;
      const [, algo, memStr, timeStr, parStr, saltB64, expectedB64] = m;
      const salt = fromB64NoPad(saltB64);
      const expected = fromB64NoPad(expectedB64);
      const actual = await new Promise((resolve, reject) => {
        crypto.argon2(
          algo,
          {
            message: Buffer.from(pwd, 'utf8'),
            nonce: salt,
            parallelism: parseInt(parStr, 10) || 1,
            tagLength: expected.length,
            memory: parseInt(memStr, 10) || ARGON2_MEMORY_KIB,
            passes: parseInt(timeStr, 10) || ARGON2_PASSES,
          },
          (err, buf) => (err ? reject(err) : resolve(buf))
        );
      });
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
  }

  if (hash.startsWith('$scrypt$')) {
    const parts = hash.split('$');
    if (parts.length >= 5) {
      const salt = fromB64NoPad(parts[3]);
      const expected = fromB64NoPad(parts[4]);
      const actual = crypto.scryptSync(pwd, salt, expected.length, { N: 16384, r: 8, p: 1 });
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
  }

  return false;
}

// ======================= 3. CHIFFREMENT AES-256-GCM DES DONNÉES SENSIBLES =======================
const ENC_PREFIX = 'enc:v1:';
let _derivedEncKey = null;

function getEncryptionKey() {
  if (_derivedEncKey) return _derivedEncKey;
  const master = (
    process.env.APP_ENCRYPTION_KEY ||
    process.env.DATA_ENCRYPTION_KEY ||
    process.env.DATABASE_URL ||
    'nzembo-server-derived-secret-key'
  ).trim();
  _derivedEncKey = Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(master, 'utf8'), Buffer.from('nzembo-at-rest-salt-v1', 'utf8'), Buffer.from('nzembo-aes-256-gcm', 'utf8'), 32)
  );
  return _derivedEncKey;
}

function encryptSensitive(plaintext) {
  if (plaintext === null || plaintext === undefined) return '';
  const str = String(plaintext);
  if (!str) return '';
  if (str.startsWith(ENC_PREFIX)) return str;
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(str, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

function decryptSensitive(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (!str) return '';
  if (!str.startsWith(ENC_PREFIX)) return str;
  try {
    const payload = str.slice(ENC_PREFIX.length);
    const parts = payload.split(':');
    if (parts.length !== 3) return '';
    const [ivB64, tagB64, ctB64] = parts;
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    return '';
  }
}

function isEncryptedValue(value) {
  return typeof value === 'string' && value.startsWith(ENC_PREFIX);
}

// ======================= 4. LIMITATION DES TENTATIVES DE CONNEXION (5 ÉCHECS -> BLOCAGE) =======================
const MAX_LOGIN_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const _memLoginAttempts = new Map();

function computeLockDurationSeconds(attempts) {
  if (attempts < MAX_LOGIN_ATTEMPTS) return 0;
  if (attempts === MAX_LOGIN_ATTEMPTS) return 20;
  if (attempts <= 7) return 30;
  return 60;
}

function buildLoginAttemptKeys(email, ip) {
  const keys = [];
  const normEmail = String(email || '').trim().toLowerCase();
  const normIp = String(ip || '').split(',')[0].trim();
  if (normEmail) keys.push(`email:${normEmail}`);
  if (normEmail && normIp) keys.push(`ip_email:${normIp}:${normEmail}`);
  else if (normIp) keys.push(`ip:${normIp}`);
  return keys.length > 0 ? keys : ['ip:unknown'];
}

function getClientIp(req) {
  const fwd = req && req.headers ? req.headers['x-forwarded-for'] : '';
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req && (req.ip || (req.socket && req.socket.remoteAddress))) || 'unknown';
}

function buildLockMessage(retryAfterSec) {
  const sec = Math.max(1, Math.ceil(Number(retryAfterSec) || 20));
  return `Trop de tentatives échouées. Veuillez patienter ${sec} seconde${sec > 1 ? 's' : ''} avant de réessayer.`;
}

async function checkLoginRateLimit(queryFn, { email = '', ip = '' } = {}) {
  const keys = buildLoginAttemptKeys(email, ip);
  const now = Date.now();
  let worst = { allowed: true, locked: false, attempts: 0, remainingAttempts: MAX_LOGIN_ATTEMPTS, retryAfterSec: 0, lockedUntilMs: 0, message: '' };

  for (const key of keys) {
    let row = _memLoginAttempts.get(key) || null;
    if (queryFn) {
      try {
        const res = await queryFn(
          `SELECT attempts, locked_until, last_attempt_at FROM auth_login_attempts WHERE attempt_key = $1 LIMIT 1`,
          [key]
        );
        if (res && res.rows && res.rows[0]) {
          const dbRow = res.rows[0];
          const dbLockedUntil = dbRow.locked_until ? new Date(dbRow.locked_until).getTime() : 0;
          const dbLast = dbRow.last_attempt_at ? new Date(dbRow.last_attempt_at).getTime() : 0;
          const dbAttempts = Number(dbRow.attempts) || 0;
          if (!row || dbAttempts > row.attempts || dbLockedUntil > row.lockedUntilMs) {
            row = { attempts: dbAttempts, lockedUntilMs: dbLockedUntil, lastAttemptMs: dbLast };
            _memLoginAttempts.set(key, row);
          }
        }
      } catch {}
    }

    if (!row) continue;
    if (row.lockedUntilMs && row.lockedUntilMs > now) {
      const retryAfterSec = Math.max(1, Math.ceil((row.lockedUntilMs - now) / 1000));
      if (retryAfterSec > worst.retryAfterSec) {
        worst = {
          allowed: false,
          locked: true,
          attempts: row.attempts,
          remainingAttempts: 0,
          retryAfterSec,
          lockedUntilMs: row.lockedUntilMs,
          message: buildLockMessage(retryAfterSec),
        };
      }
    } else if (row.lastAttemptMs && (now - row.lastAttemptMs) > ATTEMPT_WINDOW_MS) {
      _memLoginAttempts.delete(key);
    } else if (!worst.locked && row.attempts > worst.attempts) {
      worst.attempts = row.attempts;
      worst.remainingAttempts = Math.max(0, MAX_LOGIN_ATTEMPTS - row.attempts);
    }
  }

  return worst;
}

async function recordFailedLoginAttempt(queryFn, { email = '', ip = '' } = {}) {
  const keys = buildLoginAttemptKeys(email, ip);
  const now = Date.now();
  let worst = { allowed: true, locked: false, attempts: 1, remainingAttempts: MAX_LOGIN_ATTEMPTS - 1, retryAfterSec: 0, lockedUntilMs: 0, message: '' };

  for (const key of keys) {
    let prev = _memLoginAttempts.get(key) || { attempts: 0, lockedUntilMs: 0, lastAttemptMs: 0 };
    if (queryFn) {
      try {
        const res = await queryFn(
          `SELECT attempts, locked_until, last_attempt_at FROM auth_login_attempts WHERE attempt_key = $1 LIMIT 1`,
          [key]
        );
        if (res && res.rows && res.rows[0]) {
          const r = res.rows[0];
          prev = {
            attempts: Math.max(prev.attempts, Number(r.attempts) || 0),
            lockedUntilMs: Math.max(prev.lockedUntilMs, r.locked_until ? new Date(r.locked_until).getTime() : 0),
            lastAttemptMs: Math.max(prev.lastAttemptMs, r.last_attempt_at ? new Date(r.last_attempt_at).getTime() : 0),
          };
        }
      } catch {}
    }

    // Si la fenêtre est expirée (sans blocage actif), repartir à zéro
    let nextAttempts = prev.attempts;
    if (prev.lastAttemptMs && (now - prev.lastAttemptMs) > ATTEMPT_WINDOW_MS && (!prev.lockedUntilMs || prev.lockedUntilMs <= now)) {
      nextAttempts = 0;
    }

    // Si un blocage est déjà actif, ne pas réduire la durée
    if (prev.lockedUntilMs && prev.lockedUntilMs > now) {
      const retryAfterSec = Math.max(1, Math.ceil((prev.lockedUntilMs - now) / 1000));
      worst = {
        allowed: false,
        locked: true,
        attempts: prev.attempts,
        remainingAttempts: 0,
        retryAfterSec,
        lockedUntilMs: prev.lockedUntilMs,
        message: buildLockMessage(retryAfterSec),
      };
      continue;
    }

    nextAttempts += 1;
    const lockSec = computeLockDurationSeconds(nextAttempts);
    const lockedUntilMs = lockSec > 0 ? now + lockSec * 1000 : 0;
    const nextState = { attempts: nextAttempts, lockedUntilMs, lastAttemptMs: now };
    _memLoginAttempts.set(key, nextState);

    if (queryFn) {
      try {
        await queryFn(
          `INSERT INTO auth_login_attempts (attempt_key, attempts, locked_until, last_attempt_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (attempt_key) DO UPDATE SET
             attempts = EXCLUDED.attempts,
             locked_until = EXCLUDED.locked_until,
             last_attempt_at = NOW()`,
          [key, nextAttempts, lockedUntilMs ? new Date(lockedUntilMs) : null]
        );
      } catch {}
    }

    if (lockSec > 0 && lockSec >= worst.retryAfterSec) {
      worst = {
        allowed: false,
        locked: true,
        attempts: nextAttempts,
        remainingAttempts: 0,
        retryAfterSec: lockSec,
        lockedUntilMs,
        message: buildLockMessage(lockSec),
      };
    } else if (!worst.locked && nextAttempts >= worst.attempts) {
      worst = {
        allowed: true,
        locked: false,
        attempts: nextAttempts,
        remainingAttempts: Math.max(0, MAX_LOGIN_ATTEMPTS - nextAttempts),
        retryAfterSec: 0,
        lockedUntilMs: 0,
        message: '',
      };
    }
  }

  return worst;
}

async function resetLoginRateLimit(queryFn, { email = '', ip = '' } = {}) {
  const keys = buildLoginAttemptKeys(email, ip);
  for (const key of keys) {
    _memLoginAttempts.delete(key);
    if (queryFn) {
      try {
        await queryFn(`DELETE FROM auth_login_attempts WHERE attempt_key = $1`, [key]);
      } catch {}
    }
  }
  return { reset: true };
}

// ======================= 5. NETTOYAGE NOTIFICATIONS UTILISATEUR (ZÉRO PRESTATAIRE) =======================
const VENDOR_TERMS_RE = /\b(?:saspay|paytabs|suno(?:\s*api)?|musicgpt|supabase|cloudflare|r2|neon(?:\s*db)?|postgres(?:ql)?|resend|redpanda(?:ai)?|erweima|vercel|stripe|flutterwave|pawapay)\b/gi;

function sanitizeUserNotificationText(text, fallback = '') {
  const raw = String(text || '').trim();
  if (!raw) return fallback;
  let cleaned = raw
    .replace(/\s*\(\s*(?:ord_[a-z0-9-]+|TX-[a-z0-9-]+)\s*\)/gi, '')
    .replace(/\s*[-–—]\s*(?:SasPay|PayTabs|Cloudflare\s*R2|Supabase|Neon|Suno)\b/gi, '')
    .replace(VENDOR_TERMS_RE, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .trim();
  return cleaned || fallback;
}

function buildCreditAddedNotification() {
  return {
    category: 'payment',
    categoryLabel: 'Crédits',
    badgeColor: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300',
    title: 'Crédit ajouté',
    subject: '',
    content: 'Votre crédit a été ajouté.',
  };
}

module.exports = {
  MAX_LOGIN_ATTEMPTS,
  validatePasswordStrength,
  hashPasswordArgon2,
  verifyPasswordArgon2,
  encryptSensitive,
  decryptSensitive,
  isEncryptedValue,
  getClientIp,
  checkLoginRateLimit,
  recordFailedLoginAttempt,
  resetLoginRateLimit,
  sanitizeUserNotificationText,
  buildCreditAddedNotification,
};
