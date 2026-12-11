// Bygglogg – Express-server med API för datalagring på servern.
// Kör: node server.mjs
//
// Security model: the server is authoritative. The frontend's can() checks
// only hide UI; every endpoint below re-checks role + project scope,
// allowlists writable fields, and generates IDs server-side.
import express from 'express';
import pg from 'pg';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const PORT = process.env.PORT === undefined ? 4173 : Number(process.env.PORT);
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const DATA_DIR = resolve(process.env.DATA_DIR || ROOT);
const DATA_FILE = join(DATA_DIR, 'data.json');
const { Pool } = pg;
const database = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 3, idleTimeoutMillis: 10000 })
  : null;
database?.on('error', (error) => {
  console.error('PostgreSQL pool error:', error.message);
});

const ROLES = ['admin', 'arbetsledare', 'hantverkare', 'klient'];
const RANK = { admin: 4, arbetsledare: 3, hantverkare: 2, klient: 1 };
const ENTRY_TYPES = ['arbete', 'hinder', 'material', 'besok', 'anteckning'];
const WEATHER = ['Sol', 'Halvklart', 'Molnigt', 'Regn', 'Snö', 'Blåst', 'Frost'];
const TIME_STATUSES = ['utkast', 'inskickad', 'godkand', 'avvisad'];
const PROJECT_STATUSES = ['aktiv', 'avslutad', 'arkiverad'];
const INSPECTION_RESULTS = ['godkand', 'ej_lamnad', 'avvikelse'];
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER = 20;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_DRAWING_BYTES = 25 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const badRequest = (message = 'Ogiltig begäran') => new HttpError(400, message);
const forbidden = (message = 'Åtkomst nekad') => new HttpError(403, message);
const notFound = (message = 'Hittades inte') => new HttpError(404, message);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const nowIso = () => new Date().toISOString();
const genId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
const rankOf = (user) => RANK[user?.role] ?? 0;
const isAdmin = (user) => user?.role === 'admin';
const isManager = (user) => rankOf(user) >= 3; // admin + arbetsledare
const canWrite = (user) => rankOf(user) >= 2; // everyone except klient

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "connect-src 'self'",
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  });
  next();
});
// Explicit limit: drawings are data URLs of up to 25 MB (~34 MB base64).
// Photos/fika images are validated much tighter per-endpoint below.
app.use(express.json({ limit: '35mb' }));

// A persistent disk is attached to one Render instance. Serialize all writes
// so two devices editing at once cannot overwrite one another's updates.
let writeQueue = Promise.resolve();
app.use('/api', async (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const previousWrite = writeQueue;
  let releaseWrite;
  writeQueue = new Promise((resolveQueue) => { releaseWrite = resolveQueue; });
  await previousWrite;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseWrite();
  };
  res.once('finish', release);
  res.once('close', release);
  next();
});

// ------------------------------------------------------------------
// Passwords (scrypt + salt; legacy unsalted SHA-256 verified once and
// transparently rehashed on successful login)
// ------------------------------------------------------------------

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

function isLegacyHash(stored) {
  return typeof stored === 'string' && /^[a-f0-9]{64}$/.test(stored);
}

function safeEqual(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored) return false;
  if (isLegacyHash(stored)) {
    const candidate = crypto.createHash('sha256').update(password).digest();
    return safeEqual(candidate, Buffer.from(stored, 'hex'));
  }
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nRaw, rRaw, pRaw, saltB64, hashB64] = parts;
  const N = Number(nRaw); const r = Number(rRaw); const p = Number(pRaw);
  // Bound stored parameters so a tampered hash cannot DoS login.
  if (!Number.isInteger(N) || N < 1024 || N > 32768 || (N & (N - 1)) !== 0) return false;
  if (!Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8) return false;
  let salt; let expected;
  try {
    salt = Buffer.from(saltB64, 'base64');
    expected = Buffer.from(hashB64, 'base64');
  } catch { return false; }
  if (salt.length < 8 || expected.length < 16 || expected.length > 128) return false;
  const candidate = crypto.scryptSync(password, salt, expected.length, { N, r, p });
  return safeEqual(candidate, expected);
}

// Verified against when the account does not exist, so login timing does
// not reveal whether an email is registered.
const DUMMY_HASH = hashPassword(crypto.randomBytes(24).toString('hex'));

function validateNewPassword(password) {
  if (typeof password !== 'string' || password.length < 8) {
    throw badRequest('Lösenordet måste vara minst 8 tecken');
  }
  if (password.length > 1024) throw badRequest('Lösenordet är för långt');
  return password;
}

// ------------------------------------------------------------------
// Sessions: only SHA-256 hashes of tokens are stored, with expiry.
// Legacy plaintext sessionToken/sessionTokens are never accepted and
// are stripped at startup (everyone is logged out once on upgrade).
// ------------------------------------------------------------------

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

function pruneSessions(user) {
  const now = Date.now();
  const before = Array.isArray(user.sessions) ? user.sessions.length : 0;
  user.sessions = (Array.isArray(user.sessions) ? user.sessions : []).filter(
    (s) => s && typeof s.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(s.tokenHash)
      && Number.isFinite(Date.parse(s.expiresAt)) && Date.parse(s.expiresAt) > now,
  );
  let changed = user.sessions.length !== before;
  if ('sessionToken' in user) { delete user.sessionToken; changed = true; }
  if ('sessionTokens' in user) { delete user.sessionTokens; changed = true; }
  return changed;
}

function revokeSessions(user) {
  user.sessions = [];
  delete user.sessionToken;
  delete user.sessionTokens;
}

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.trim()) return null;
  return header.startsWith('Bearer ') ? header.slice(7).trim() : header.trim();
}

// ------------------------------------------------------------------
// Data storage (whole-state JSON, unchanged architecture)
// ------------------------------------------------------------------

function createDefaultData() {
  return {
    version: 1,
    revision: 0,
    settings: {
      companyName: 'INCON AB',
      orgNumber: '556123-4567',
      workdayHours: 8,
      lunchMinutes: 30,
      autoLunch: true,
      weekStart: 1,
      reportLimitDays: 7,
    },
    projects: [],
    users: [],
    templates: [],
    activities: [],
    entries: [],
    timeReports: [],
    inspections: [],
    photos: {},
    drawings: [],
    fika: [],
  };
}

const COLLECTIONS = ['projects', 'users', 'templates', 'activities', 'entries', 'timeReports', 'inspections', 'drawings', 'fika'];

function ensureShape(data) {
  const defaults = createDefaultData();
  if (!data || typeof data !== 'object' || Array.isArray(data)) return defaults;
  for (const key of COLLECTIONS) if (!Array.isArray(data[key])) data[key] = [];
  if (!data.photos || typeof data.photos !== 'object' || Array.isArray(data.photos)) data.photos = {};
  data.settings = { ...defaults.settings, ...(data.settings && typeof data.settings === 'object' ? data.settings : {}) };
  if (!Number.isFinite(Number(data.revision))) data.revision = 0;
  return data;
}

async function readData() {
  if (database) {
    const result = await database.query('SELECT payload FROM bygglogg_state WHERE id = 1');
    return ensureShape(result.rows[0]?.payload ?? createDefaultData());
  }
  try {
    const raw = await readFile(DATA_FILE, 'utf-8');
    return ensureShape(JSON.parse(raw));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return createDefaultData();
  }
}

async function writeData(data) {
  data.revision = (Number(data.revision) || 0) + 1;
  data.updatedAt = nowIso();
  if (database) {
    await database.query(
      `INSERT INTO bygglogg_state (id, payload) VALUES (1, $1::jsonb)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`,
      [JSON.stringify(data)],
    );
    return;
  }
  await mkdir(DATA_DIR, { recursive: true });
  const tempFile = join(DATA_DIR, `.data-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  await writeFile(tempFile, JSON.stringify(data, null, 2), 'utf-8');
  await rename(tempFile, DATA_FILE);
}

function bootstrapAdmin() {
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!email || !password) return null;
  return {
    id: genId('usr'),
    name: process.env.BOOTSTRAP_ADMIN_NAME?.trim() || 'Administratör',
    email,
    role: 'admin',
    active: true,
    projectIds: [],
    passwordHash: hashPassword(password),
    sessions: [],
  };
}

async function initializeData() {
  if (database) {
    await database.query(`
      CREATE TABLE IF NOT EXISTS bygglogg_state (
        id SMALLINT PRIMARY KEY CHECK (id = 1),
        payload JSONB NOT NULL
      )
    `);
    const current = await database.query('SELECT payload FROM bygglogg_state WHERE id = 1');
    if (!current.rowCount) {
      const data = createDefaultData();
      const admin = bootstrapAdmin();
      if (admin) data.users.push(admin);
      await database.query(
        'INSERT INTO bygglogg_state (id, payload) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING',
        [JSON.stringify(data)],
      );
      return;
    }
    const data = ensureShape(current.rows[0].payload);
    let changed = false;
    for (const user of data.users) changed = pruneSessions(user) || changed;
    if (changed) await writeData(data);
    return;
  }

  await mkdir(DATA_DIR, { recursive: true });
  let raw;
  try {
    raw = await readFile(DATA_FILE, 'utf-8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const data = createDefaultData();
    const admin = bootstrapAdmin();
    if (admin) data.users.push(admin);
    await writeData(data);
    return;
  }
  const data = ensureShape(JSON.parse(raw));
  let changed = false;
  for (const user of data.users) changed = pruneSessions(user) || changed;
  if (changed) await writeData(data);
}

// ------------------------------------------------------------------
// Validation helpers (allowlist-style: only named fields are read)
// ------------------------------------------------------------------

function bodyOf(req) {
  if (req.body === undefined || req.body === null) return {};
  if (typeof req.body !== 'object' || Array.isArray(req.body)) throw badRequest('Ogiltig JSON-kropp');
  return req.body;
}

function optString(body, key, { max = 500, allowEmpty = true } = {}) {
  if (!(key in body) || body[key] === undefined) return undefined;
  const value = body[key];
  if (value === null) return allowEmpty ? '' : (() => { throw badRequest(`Fältet ${key} krävs`); })();
  if (typeof value !== 'string') throw badRequest(`Fältet ${key} måste vara text`);
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) throw badRequest(`Fältet ${key} krävs`);
  if (trimmed.length > max) throw badRequest(`Fältet ${key} är för långt`);
  return trimmed;
}

function reqString(body, key, options = {}) {
  const value = optString(body, key, { ...options, allowEmpty: false });
  if (value === undefined) throw badRequest(`Fältet ${key} krävs`);
  return value;
}

function optBool(body, key) {
  if (!(key in body) || body[key] === undefined) return undefined;
  if (typeof body[key] !== 'boolean') throw badRequest(`Fältet ${key} måste vara sant/falskt`);
  return body[key];
}

function optNumber(body, key, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (!(key in body) || body[key] === undefined) return undefined;
  if (body[key] === null) return null;
  const value = typeof body[key] === 'number' ? body[key] : Number(body[key]);
  if (!Number.isFinite(value) || value < min || value > max) throw badRequest(`Fältet ${key} är ogiltigt`);
  return integer ? Math.round(value) : value;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function optDate(body, key, { allowEmpty = true } = {}) {
  const value = optString(body, key, { max: 10, allowEmpty });
  if (value === undefined) return undefined;
  if (value === '' && allowEmpty) return '';
  if (!isValidDate(value)) throw badRequest(`Fältet ${key} måste vara ett datum (ÅÅÅÅ-MM-DD)`);
  return value;
}

function optEnum(body, key, allowed) {
  const value = optString(body, key, { max: 50 });
  if (value === undefined) return undefined;
  if (!allowed.includes(value)) throw badRequest(`Fältet ${key} har ett ogiltigt värde`);
  return value;
}

function optEnumArray(body, key, allowed, { maxItems = 20 } = {}) {
  if (!(key in body) || body[key] === undefined) return undefined;
  if (!Array.isArray(body[key]) || body[key].length > maxItems) throw badRequest(`Fältet ${key} är ogiltigt`);
  const values = [...new Set(body[key])];
  if (values.some((v) => !allowed.includes(v))) throw badRequest(`Fältet ${key} har ett ogiltigt värde`);
  return values;
}

function optId(body, key) {
  const value = optString(body, key, { max: 200 });
  return value === '' ? '' : value;
}

function validateEmail(value) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) || value.length > 254) {
    throw badRequest('Ogiltig e-postadress');
  }
  return value.toLowerCase();
}

// Validates a base64 data URL and returns it unchanged. Rejects SVG and
// other scriptable types for images.
function validateDataUrl(value, { mimes, maxBytes, field = 'dataUrl' }) {
  if (typeof value !== 'string') throw badRequest(`Fältet ${field} krävs`);
  const match = value.match(/^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) throw badRequest(`Fältet ${field} är ogiltigt`);
  const mime = match[1].toLowerCase();
  if (!mimes.some((allowed) => (allowed.endsWith('/*') ? mime.startsWith(allowed.slice(0, -1)) : mime === allowed))) {
    throw badRequest(`Filtypen ${mime} är inte tillåten`);
  }
  const base64 = match[2].replace(/\s/g, '');
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  if (bytes > maxBytes) throw badRequest('Filen är för stor');
  return { dataUrl: value, mime, bytes, approxBytes: bytes };
}

const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

// ------------------------------------------------------------------
// Authorization / visibility
// ------------------------------------------------------------------

function canAccessProject(user, projectId) {
  if (!projectId) return false;
  if (isAdmin(user)) return true;
  return Array.isArray(user.projectIds) && user.projectIds.includes(projectId);
}

function requireProjectAccess(data, user, projectId) {
  if (!data.projects.some((p) => p.id === projectId)) throw badRequest('Projektet hittades inte');
  if (!canAccessProject(user, projectId)) throw forbidden('Du har inte tillgång till projektet');
}

function visibleProjects(data, user) {
  return data.projects.filter((p) => canAccessProject(user, p.id));
}

function entryVisible(user, entry) {
  if (!canAccessProject(user, entry.projectId)) return false;
  if (user.role === 'klient') return entry.published === true;
  return true;
}

function timeVisible(user, report) {
  if (user.role === 'klient') return false;
  if (!canAccessProject(user, report.projectId)) return false;
  if (isManager(user)) return true;
  return report.userId === user.id;
}

function fikaVisible(user, item) {
  if (isAdmin(user)) return true;
  if (item.assignedTo === user.id || item.createdBy === user.id) return true;
  if (user.role === 'klient') return false;
  if (!item.projectId) return canWrite(user);
  return canAccessProject(user, item.projectId);
}

function drawingVisible(user, drawing) {
  if (isAdmin(user)) return true;
  return canAccessProject(user, drawing.projectId);
}

function drawingCategory(name = '', type = '') {
  const ext = String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  const mime = String(type).toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'ifc') return 'ifc';
  if (mime === 'application/pdf') return 'pdf';
  if (mime === 'application/x-step' || mime === 'application/ifc') return 'ifc';
  return 'other';
}

// Canonical drawing shape is flat: { id, projectId, name, type, size,
// dataUrl, category, uploadedBy, uploadedAt }. Older records stored the
// file fields nested under `file`; flatten those on read so existing
// data keeps rendering, and never write the nested shape again.
function normalizeDrawing(drawing) {
  if (!drawing || typeof drawing !== 'object') return drawing;
  const file = (drawing.file && typeof drawing.file === 'object' && !Array.isArray(drawing.file))
    ? drawing.file : {};
  const { file: _nested, ...rest } = drawing;
  const name = rest.name ?? file.name ?? '';
  const type = rest.type ?? file.type ?? '';
  const category = ['pdf', 'ifc', 'other'].includes(rest.category)
    ? rest.category
    : drawingCategory(name, type);
  return {
    ...rest,
    name,
    type,
    size: rest.size ?? file.size ?? null,
    dataUrl: rest.dataUrl ?? file.dataUrl ?? '',
    category,
  };
}

function publicUserFor(actor, user) {
  const self = actor.id === user.id;
  const out = {
    id: user.id,
    name: user.name,
    role: user.role,
    active: user.active !== false,
    projectIds: isAdmin(actor) || self
      ? (Array.isArray(user.projectIds) ? user.projectIds : [])
      : (Array.isArray(user.projectIds) ? user.projectIds.filter((id) => canAccessProject(actor, id)) : []),
  };
  if (isAdmin(actor) || self) out.email = user.email;
  return out;
}

function resolvePhotoEntity(data, user, entityType, entityId) {
  if (entityType === 'entry') {
    const entry = data.entries.find((e) => e.id === entityId);
    if (!entry) throw notFound('Inlägget hittades inte');
    return { kind: 'entry', entry, projectId: entry.projectId, visible: entryVisible(user, entry) };
  }
  if (entityType === 'inspection-item') {
    for (const inspection of data.inspections) {
      const item = (inspection.items ?? []).find((i) => i.id === entityId);
      if (item) {
        return {
          kind: 'inspection-item',
          inspection,
          item,
          projectId: inspection.projectId,
          visible: canAccessProject(user, inspection.projectId),
        };
      }
    }
    throw notFound('Kontrollpunkten hittades inte');
  }
  throw badRequest('Ogiltig entitetstyp för foto');
}

function scopedPhotos(data, user) {
  if (isAdmin(user)) return data.photos;
  const out = {};
  for (const [key, photos] of Object.entries(data.photos)) {
    const sepIndex = key.indexOf(':');
    if (sepIndex < 0) continue;
    try {
      const resolved = resolvePhotoEntity(data, user, key.slice(0, sepIndex), key.slice(sepIndex + 1));
      if (resolved.visible) out[key] = photos;
    } catch { /* entity gone or unknown type: do not leak */ }
  }
  return out;
}

function scopedData(data, user) {
  const entries = data.entries.filter((e) => entryVisible(user, e));
  const timeReports = data.timeReports.filter((r) => timeVisible(user, r));
  const inspections = data.inspections.filter((i) => canAccessProject(user, i.projectId));
  const drawings = data.drawings.filter((d) => drawingVisible(user, d)).map(normalizeDrawing);
  const fika = data.fika.filter((f) => fikaVisible(user, f));

  // Non-admins see themselves, people sharing a project, and anyone
  // referenced by data they can see (so names resolve in the UI).
  // Emails are stripped for everyone except self/admin in publicUserFor.
  const referenced = new Set([user.id]);
  for (const e of entries) {
    if (e.authorId) referenced.add(e.authorId);
    for (const c of e.comments ?? []) if (c.userId) referenced.add(c.userId);
  }
  for (const r of timeReports) if (r.userId) referenced.add(r.userId);
  for (const i of inspections) {
    if (i.inspectorId) referenced.add(i.inspectorId);
    if (i.signedBy) referenced.add(i.signedBy);
    for (const item of i.items ?? []) if (item.responsible) referenced.add(item.responsible);
  }
  for (const f of fika) {
    if (f.assignedTo) referenced.add(f.assignedTo);
    if (f.createdBy) referenced.add(f.createdBy);
  }
  for (const d of drawings) if (d.uploadedBy) referenced.add(d.uploadedBy);

  const users = data.users.filter((u) => {
    if (isAdmin(user) || referenced.has(u.id)) return true;
    return (u.projectIds ?? []).some((id) => canAccessProject(user, id));
  });

  return {
    version: data.version ?? 1,
    revision: data.revision,
    updatedAt: data.updatedAt ?? null,
    settings: data.settings,
    projects: visibleProjects(data, user),
    users: users.map((u) => publicUserFor(user, u)),
    templates: data.templates,
    activities: data.activities,
    entries,
    timeReports,
    inspections,
    photos: scopedPhotos(data, user),
    drawings,
    fika,
  };
}

// ------------------------------------------------------------------
// Auth middleware + login rate limiting
// ------------------------------------------------------------------

const loginFailures = new Map(); // `${ip}|${email}` -> failure timestamps

function loginRateLimited(key) {
  const now = Date.now();
  const recent = (loginFailures.get(key) ?? []).filter((t) => now - t < LOGIN_WINDOW_MS);
  if (recent.length) loginFailures.set(key, recent); else loginFailures.delete(key);
  return recent.length >= LOGIN_MAX_FAILURES;
}

function recordLoginFailure(key) {
  const now = Date.now();
  const recent = (loginFailures.get(key) ?? []).filter((t) => now - t < LOGIN_WINDOW_MS);
  recent.push(now);
  loginFailures.set(key, recent);
  if (loginFailures.size > 10000) loginFailures.clear();
}

async function requireAuth(req, res, next) {
  try {
    const token = bearerToken(req);
    if (!token) return res.status(401).json({ error: 'Inloggning krävs' });
    const tokenHash = hashToken(token);
    const data = await readData();
    const now = Date.now();
    const user = data.users.find((u) => (u.sessions ?? []).some(
      (s) => s.tokenHash === tokenHash && Date.parse(s.expiresAt) > now,
    ));
    if (!user || user.active === false) {
      return res.status(401).json({ error: 'Ogiltig inloggning' });
    }
    req.userId = user.id;
    req.sessionTokenHash = tokenHash;
    next();
  } catch (error) {
    next(error);
  }
}

// Fresh actor from the data snapshot a handler is about to mutate.
function actorOf(data, req) {
  const user = data.users.find((u) => u.id === req.userId);
  if (!user || user.active === false) throw new HttpError(401, 'Ogiltig inloggning');
  return user;
}

function requireAdmin(user) {
  if (!isAdmin(user)) throw forbidden('Endast administratör kan göra detta');
}
function requireManager(user) {
  if (!isManager(user)) throw forbidden('Endast arbetsledare eller administratör kan göra detta');
}
function requireWriter(user) {
  if (!canWrite(user)) throw forbidden('Din roll kan inte ändra detta');
}

// ------------------------------------------------------------------
// Static files (restricted to assets/ and src/, no traversal, no /test)
// ------------------------------------------------------------------

app.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.sendFile(join(ROOT, 'index.html'));
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

function serveStaticDir(dirName) {
  const baseDir = resolve(ROOT, dirName);
  return (req, res) => {
    let decoded;
    try {
      decoded = decodeURIComponent(req.path);
    } catch {
      return res.status(400).json({ error: 'Ogiltig sökväg' });
    }
    const relative = decoded.replace(new RegExp(`^/${dirName}/?`), '');
    const filePath = resolve(baseDir, relative);
    if (filePath !== baseDir && !filePath.startsWith(baseDir + sep)) {
      return res.status(403).json({ error: 'Åtkomst nekad' });
    }
    res.set('Cache-Control', 'no-cache');
    res.sendFile(filePath, { dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) res.status(404).json({ error: 'Hittades inte' });
    });
  };
}
app.get('/assets/*', serveStaticDir('assets'));
app.get('/src/*', serveStaticDir('src'));

// ------------------------------------------------------------------
// Auth endpoints
// ------------------------------------------------------------------

app.post('/api/login', wrap(async (req, res) => {
  const body = bodyOf(req);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password || password.length > 1024) {
    return res.status(400).json({ error: 'E-post och lösenord krävs' });
  }
  const rateKey = `${req.ip}|${email}`;
  if (loginRateLimited(rateKey)) {
    return res.status(429).json({ error: 'För många misslyckade inloggningsförsök. Försök igen senare.' });
  }
  const data = await readData();
  const user = data.users.find((u) => u.email?.toLowerCase() === email && u.active !== false);
  const passwordOk = verifyPassword(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !passwordOk) {
    recordLoginFailure(rateKey);
    return res.status(401).json({ error: 'Felaktig e-postadress eller lösenord' });
  }
  loginFailures.delete(rateKey);
  if (isLegacyHash(user.passwordHash)) user.passwordHash = hashPassword(password);
  pruneSessions(user);
  const token = crypto.randomBytes(32).toString('hex');
  user.sessions = [
    ...user.sessions,
    { tokenHash: hashToken(token), createdAt: nowIso(), expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString() },
  ].slice(-MAX_SESSIONS_PER_USER);
  await writeData(data);
  res.json({
    token,
    user: { id: user.id, name: user.name, email: user.email, role: user.role, projectIds: user.projectIds ?? [] },
  });
}));

app.post('/api/logout', wrap(async (req, res) => {
  const token = bearerToken(req);
  if (token) {
    const tokenHash = hashToken(token);
    const data = await readData();
    const user = data.users.find((u) => (u.sessions ?? []).some((s) => s.tokenHash === tokenHash));
    if (user) {
      user.sessions = user.sessions.filter((s) => s.tokenHash !== tokenHash);
      pruneSessions(user);
      await writeData(data);
    }
  }
  res.json({ ok: true });
}));

app.get('/api/me', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  res.json({
    id: user.id, name: user.name, email: user.email, role: user.role, projectIds: user.projectIds ?? [],
  });
}));

app.get('/api/sync', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const revision = Number(data.revision) || 0;
  if (Number(req.query.since) === revision) return res.status(304).end();
  res.json({ revision, updatedAt: data.updatedAt ?? null, data: scopedData(data, user) });
}));

// ------------------------------------------------------------------
// Administration entities (admin-only writes): projects, users,
// templates, activities, settings
// ------------------------------------------------------------------

function projectFields(body, { partial = false } = {}) {
  const out = {};
  const name = partial ? optString(body, 'name', { max: 200, allowEmpty: false }) : reqString(body, 'name', { max: 200 });
  if (name !== undefined) out.name = name;
  for (const key of ['number', 'client', 'address']) {
    const value = optString(body, key, { max: 300 });
    if (value !== undefined) out[key] = value;
  }
  const status = optEnum(body, 'status', PROJECT_STATUSES);
  if (status !== undefined) out.status = status;
  for (const key of ['startDate', 'endDate']) {
    const value = optDate(body, key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

app.get('/api/projects', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  res.json(visibleProjects(data, actorOf(data, req)));
}));

app.post('/api/projects', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const item = {
    number: '', client: '', address: '', status: 'aktiv', startDate: '', endDate: '',
    ...projectFields(bodyOf(req)),
    id: genId('prj'),
    createdAt: nowIso(),
  };
  data.projects.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

app.put('/api/projects/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const item = data.projects.find((p) => p.id === req.params.id);
  if (!item) throw notFound('Projektet hittades inte');
  Object.assign(item, projectFields(bodyOf(req), { partial: true }), { updatedAt: nowIso() });
  await writeData(data);
  res.json(item);
}));

app.delete('/api/projects/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const before = data.projects.length;
  data.projects = data.projects.filter((p) => p.id !== req.params.id);
  if (data.projects.length === before) throw notFound('Projektet hittades inte');
  await writeData(data);
  res.json({ ok: true });
}));

function userFields(data, body, { partial = false, selfId = null } = {}) {
  const out = {};
  const name = partial ? optString(body, 'name', { max: 200, allowEmpty: false }) : reqString(body, 'name', { max: 200 });
  if (name !== undefined) out.name = name;
  const emailRaw = partial ? optString(body, 'email', { max: 254, allowEmpty: false }) : reqString(body, 'email', { max: 254 });
  if (emailRaw !== undefined) {
    out.email = validateEmail(emailRaw);
    const clash = data.users.some((u) => u.id !== selfId && u.email?.toLowerCase() === out.email);
    if (clash) throw new HttpError(409, 'E-postadressen används redan');
  }
  const role = optEnum(body, 'role', ROLES);
  if (role !== undefined) out.role = role;
  const active = optBool(body, 'active');
  if (active !== undefined) out.active = active;
  if ('projectIds' in body && body.projectIds !== undefined) {
    if (!Array.isArray(body.projectIds) || body.projectIds.length > 500
      || body.projectIds.some((id) => typeof id !== 'string')) {
      throw badRequest('Fältet projectIds är ogiltigt');
    }
    const ids = [...new Set(body.projectIds)];
    if (ids.some((id) => !data.projects.some((p) => p.id === id))) {
      throw badRequest('Projektåtkomsten innehåller ett okänt projekt');
    }
    out.projectIds = ids;
  }
  return out;
}

function assertNotLastAdmin(data, target, changes) {
  const losesAdmin = target.role === 'admin' && target.active !== false
    && ((changes.role && changes.role !== 'admin') || changes.active === false || changes.delete === true);
  if (!losesAdmin) return;
  const otherAdmins = data.users.filter((u) => u.id !== target.id && u.role === 'admin' && u.active !== false);
  if (!otherAdmins.length) throw new HttpError(409, 'Det måste finnas minst en aktiv administratör');
}

app.get('/api/users', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  res.json(scopedData(data, user).users);
}));

app.post('/api/users', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const actor = actorOf(data, req);
  requireAdmin(actor);
  const body = bodyOf(req);
  const fields = userFields(data, body);
  const item = {
    role: 'hantverkare', active: true, projectIds: [],
    ...fields,
    id: genId('usr'),
    sessions: [],
    createdAt: nowIso(),
  };
  // Password may be set here or afterwards via /api/users/:id/password
  // (the admin UI does the latter). Never accept a supplied hash.
  if ('password' in body && body.password !== undefined && body.password !== '') {
    item.passwordHash = hashPassword(validateNewPassword(body.password));
  }
  data.users.push(item);
  await writeData(data);
  res.status(201).json(publicUserFor(actor, item));
}));

app.put('/api/users/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const actor = actorOf(data, req);
  requireAdmin(actor);
  const target = data.users.find((u) => u.id === req.params.id);
  if (!target) throw notFound('Användaren hittades inte');
  const body = bodyOf(req);
  const fields = userFields(data, body, { partial: true, selfId: target.id });
  assertNotLastAdmin(data, target, fields);
  const wasActive = target.active !== false;
  Object.assign(target, fields, { updatedAt: nowIso() });
  if ('password' in body && body.password !== undefined && body.password !== '') {
    target.passwordHash = hashPassword(validateNewPassword(body.password));
    revokeSessions(target);
  }
  if (wasActive && target.active === false) revokeSessions(target);
  await writeData(data);
  res.json(publicUserFor(actor, target));
}));

app.delete('/api/users/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const actor = actorOf(data, req);
  requireAdmin(actor);
  const target = data.users.find((u) => u.id === req.params.id);
  if (!target) throw notFound('Användaren hittades inte');
  if (target.id === actor.id) throw new HttpError(409, 'Du kan inte ta bort ditt eget konto');
  assertNotLastAdmin(data, target, { delete: true });
  data.users = data.users.filter((u) => u.id !== target.id);
  await writeData(data);
  res.json({ ok: true });
}));

app.put('/api/users/:id/password', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const actor = actorOf(data, req);
  if (!isAdmin(actor) && actor.id !== req.params.id) {
    throw forbidden('Du kan bara ändra ditt eget lösenord');
  }
  const target = data.users.find((u) => u.id === req.params.id);
  if (!target) throw notFound('Användaren hittades inte');
  target.passwordHash = hashPassword(validateNewPassword(bodyOf(req).password));
  revokeSessions(target); // changing a password logs out every device
  await writeData(data);
  res.json({ ok: true });
}));

function templateFields(body, { partial = false } = {}) {
  const out = {};
  const name = partial ? optString(body, 'name', { max: 200, allowEmpty: false }) : reqString(body, 'name', { max: 200 });
  if (name !== undefined) out.name = name;
  const description = optString(body, 'description', { max: 1000 });
  if (description !== undefined) out.description = description;
  const safety = optBool(body, 'safety');
  if (safety !== undefined) out.safety = safety;
  if ('items' in body && body.items !== undefined) {
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 200) {
      throw badRequest('Mallen behöver 1–200 kontrollpunkter');
    }
    out.items = body.items.map((raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('Ogiltig kontrollpunkt');
      return {
        id: genId('tpl'),
        group: optString(raw, 'group', { max: 200 }) ?? '',
        label: reqString(raw, 'label', { max: 500 }),
        ...(optString(raw, 'ref', { max: 200 }) ? { ref: optString(raw, 'ref', { max: 200 }) } : {}),
      };
    });
  } else if (!partial) {
    throw badRequest('Mallen behöver kontrollpunkter');
  }
  return out;
}

app.get('/api/templates', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  actorOf(data, req);
  res.json(data.templates);
}));

app.post('/api/templates', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const item = { description: '', safety: true, ...templateFields(bodyOf(req)), id: genId('tmp'), createdAt: nowIso() };
  data.templates.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

app.put('/api/templates/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const item = data.templates.find((t) => t.id === req.params.id);
  if (!item) throw notFound('Mallen hittades inte');
  Object.assign(item, templateFields(bodyOf(req), { partial: true }), { updatedAt: nowIso() });
  await writeData(data);
  res.json(item);
}));

app.delete('/api/templates/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const before = data.templates.length;
  data.templates = data.templates.filter((t) => t.id !== req.params.id);
  if (data.templates.length === before) throw notFound('Mallen hittades inte');
  await writeData(data);
  res.json({ ok: true });
}));

function activityFields(body, { partial = false } = {}) {
  const out = {};
  const name = partial ? optString(body, 'name', { max: 200, allowEmpty: false }) : reqString(body, 'name', { max: 200 });
  if (name !== undefined) out.name = name;
  const billable = optBool(body, 'billable');
  if (billable !== undefined) out.billable = billable;
  return out;
}

app.get('/api/activities', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  actorOf(data, req);
  res.json(data.activities);
}));

app.post('/api/activities', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const item = { billable: true, ...activityFields(bodyOf(req)), id: genId('act'), createdAt: nowIso() };
  data.activities.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

app.put('/api/activities/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const item = data.activities.find((a) => a.id === req.params.id);
  if (!item) throw notFound('Aktiviteten hittades inte');
  Object.assign(item, activityFields(bodyOf(req), { partial: true }), { updatedAt: nowIso() });
  await writeData(data);
  res.json(item);
}));

app.delete('/api/activities/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const before = data.activities.length;
  data.activities = data.activities.filter((a) => a.id !== req.params.id);
  if (data.activities.length === before) throw notFound('Aktiviteten hittades inte');
  await writeData(data);
  res.json({ ok: true });
}));

app.get('/api/settings', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  actorOf(data, req);
  res.json(data.settings);
}));

app.put('/api/settings', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  requireAdmin(actorOf(data, req));
  const body = bodyOf(req);
  const out = {};
  const companyName = optString(body, 'companyName', { max: 200, allowEmpty: false });
  if (companyName !== undefined) out.companyName = companyName;
  const orgNumber = optString(body, 'orgNumber', { max: 50 });
  if (orgNumber !== undefined) out.orgNumber = orgNumber;
  const workdayHours = optNumber(body, 'workdayHours', { min: 1, max: 24 });
  if (workdayHours !== undefined && workdayHours !== null) out.workdayHours = workdayHours;
  const lunchMinutes = optNumber(body, 'lunchMinutes', { min: 0, max: 240, integer: true });
  if (lunchMinutes !== undefined && lunchMinutes !== null) out.lunchMinutes = lunchMinutes;
  const autoLunch = optBool(body, 'autoLunch');
  if (autoLunch !== undefined) out.autoLunch = autoLunch;
  const weekStart = optNumber(body, 'weekStart', { min: 0, max: 6, integer: true });
  if (weekStart !== undefined && weekStart !== null) out.weekStart = weekStart;
  const reportLimitDays = optNumber(body, 'reportLimitDays', { min: 1, max: 365, integer: true });
  if (reportLimitDays !== undefined && reportLimitDays !== null) out.reportLimitDays = reportLimitDays;
  data.settings = { ...data.settings, ...out };
  await writeData(data);
  res.json(data.settings);
}));

// ------------------------------------------------------------------
// Daybook entries
// ------------------------------------------------------------------

function entryFields(body, { partial = false } = {}) {
  const out = {};
  const text = partial ? optString(body, 'text', { max: 10000, allowEmpty: false }) : reqString(body, 'text', { max: 10000 });
  if (text !== undefined) out.text = text;
  const types = optEnumArray(body, 'types', ENTRY_TYPES);
  const type = optEnum(body, 'type', ENTRY_TYPES);
  if (types !== undefined) {
    if (!types.length) throw badRequest('Välj minst en kategori');
    out.types = types;
    out.type = types[0];
  } else if (type !== undefined) {
    out.type = type;
    out.types = [type];
  } else if (!partial) {
    out.type = 'arbete';
    out.types = ['arbete'];
  }
  const weather = optString(body, 'weather', { max: 50 });
  if (weather !== undefined) {
    if (weather && !WEATHER.includes(weather)) throw badRequest('Ogiltigt väder');
    out.weather = weather;
  }
  const temperature = optNumber(body, 'temperature', { min: -60, max: 60 });
  if (temperature !== undefined) out.temperature = temperature;
  return out;
}

app.get('/api/entries', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  res.json(data.entries.filter((e) => entryVisible(user, e)));
}));

app.post('/api/entries', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const body = bodyOf(req);
  const projectId = reqString(body, 'projectId', { max: 200 });
  requireProjectAccess(data, user, projectId);
  const date = optDate(body, 'date', { allowEmpty: false });
  if (!date) throw badRequest('Datum krävs');
  const wantPublish = optBool(body, 'publish') ?? optBool(body, 'published') ?? false;
  const item = {
    weather: '', temperature: null,
    ...entryFields(body),
    id: genId('ent'),
    projectId,
    date,
    authorId: user.id,
    // Only managers may publish; a hantverkare's publish flag is ignored.
    published: isManager(user) ? wantPublish : false,
    locked: false,
    comments: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  data.entries.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

function findEntryForWrite(data, user, id) {
  const entry = data.entries.find((e) => e.id === id);
  if (!entry || !canAccessProject(user, entry.projectId)) throw notFound('Inlägget hittades inte');
  requireWriter(user);
  if (!isManager(user) && entry.authorId !== user.id) {
    throw forbidden('Du kan bara ändra dina egna inlägg');
  }
  if (entry.locked) throw new HttpError(409, 'Inlägget är låst');
  return entry;
}

app.put('/api/entries/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const entry = findEntryForWrite(data, user, req.params.id);
  // projectId/date/author/published/locked/comments are not writable here.
  Object.assign(entry, entryFields(bodyOf(req), { partial: true }), { updatedAt: nowIso() });
  await writeData(data);
  res.json(entry);
}));

app.delete('/api/entries/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const entry = findEntryForWrite(data, user, req.params.id);
  data.entries = data.entries.filter((e) => e.id !== entry.id);
  delete data.photos[`entry:${entry.id}`];
  await writeData(data);
  res.json({ ok: true });
}));

function entryDayAction(action) {
  return wrap(async (req, res) => {
    const data = await readData();
    const user = actorOf(data, req);
    requireManager(user);
    const body = bodyOf(req);
    if (!Array.isArray(body.projectIds) || !body.projectIds.length
      || body.projectIds.some((id) => typeof id !== 'string')) {
      throw badRequest('projectIds krävs');
    }
    const date = optDate(body, 'date', { allowEmpty: false });
    if (!date) throw badRequest('Datum krävs');
    for (const projectId of body.projectIds) requireProjectAccess(data, user, projectId);
    for (const entry of data.entries) {
      if (entry.date !== date || !body.projectIds.includes(entry.projectId)) continue;
      if (action === 'publish') entry.published = true;
      if (action === 'unpublish' && !entry.locked) entry.published = false;
      if (action === 'lock') { entry.locked = true; entry.published = true; }
      if (action === 'unlock') entry.locked = false;
      entry.updatedAt = nowIso();
    }
    await writeData(data);
    res.json({ ok: true });
  });
}
app.post('/api/entries/publish', requireAuth, entryDayAction('publish'));
app.post('/api/entries/unpublish', requireAuth, entryDayAction('unpublish'));
app.post('/api/entries/lock', requireAuth, entryDayAction('lock'));
app.post('/api/entries/unlock', requireAuth, entryDayAction('unlock'));

app.post('/api/entries/:id/comments', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const entry = data.entries.find((e) => e.id === req.params.id);
  if (!entry || !entryVisible(user, entry)) throw notFound('Inlägget hittades inte');
  // klient reaches here only for published, scoped entries (entryVisible).
  const text = reqString(bodyOf(req), 'text', { max: 1000 });
  entry.comments = Array.isArray(entry.comments) ? entry.comments : [];
  const comment = { id: genId('c'), userId: user.id, text, createdAt: nowIso() };
  entry.comments.push(comment);
  await writeData(data);
  res.status(201).json(comment);
}));

// ------------------------------------------------------------------
// Time reports
// ------------------------------------------------------------------

function assertTimeStatusAllowed(actor, reportUserId, status) {
  if (status === 'godkand' || status === 'avvisad') {
    requireManager(actor);
    if (reportUserId === actor.id && !isAdmin(actor)) {
      throw forbidden('Du kan inte godkänna eller avvisa din egen tidsrapport');
    }
  }
}

function resolveReportUser(data, actor, projectId, requestedUserId) {
  const userId = isManager(actor) && requestedUserId ? requestedUserId : actor.id;
  const target = data.users.find((u) => u.id === userId);
  if (!target || target.active === false) throw badRequest('Användaren hittades inte');
  if (!isAdmin(target) && !canAccessProject(target, projectId) && target.id !== actor.id) {
    throw badRequest('Användaren har inte tillgång till projektet');
  }
  return target.id;
}

function timeFields(body, { partial = false } = {}) {
  const out = {};
  const date = optDate(body, 'date', { allowEmpty: false });
  if (date !== undefined) out.date = date;
  else if (!partial) throw badRequest('Datum krävs');
  const minutes = optNumber(body, 'minutes', { min: 1, max: 1440, integer: true });
  if (minutes !== undefined && minutes !== null) out.minutes = minutes;
  else if (!partial) throw badRequest('Minuter krävs');
  const activity = optString(body, 'activity', { max: 200 });
  if (activity !== undefined) out.activity = activity;
  const note = optString(body, 'note', { max: 2000 });
  if (note !== undefined) out.note = note;
  const source = body.source === null ? null : optString(body, 'source', { max: 500 });
  if (source !== undefined) out.source = source;
  return out;
}

app.get('/api/timeReports', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  res.json(data.timeReports.filter((r) => timeVisible(user, r)));
}));

app.post('/api/timeReports', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const body = bodyOf(req);
  const projectId = reqString(body, 'projectId', { max: 200 });
  requireProjectAccess(data, user, projectId);
  const userId = resolveReportUser(data, user, projectId, optId(body, 'userId'));
  const status = optEnum(body, 'status', TIME_STATUSES) ?? 'utkast';
  assertTimeStatusAllowed(user, userId, status);
  const item = {
    activity: '', note: '', source: null,
    ...timeFields(body),
    id: genId('tid'),
    projectId,
    userId,
    status,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  data.timeReports.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

function findReportForWrite(data, user, id) {
  const report = data.timeReports.find((r) => r.id === id);
  if (!report || !canAccessProject(user, report.projectId)) throw notFound('Tidsrapporten hittades inte');
  requireWriter(user);
  if (!isManager(user) && report.userId !== user.id) {
    throw forbidden('Du kan bara ändra dina egna tidsrapporter');
  }
  if (report.status === 'godkand' && !isAdmin(user)
    && (!isManager(user) || report.userId === user.id)) {
    throw new HttpError(409, 'Godkända tidsrapporter kan inte ändras');
  }
  return report;
}

app.put('/api/timeReports/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const report = findReportForWrite(data, user, req.params.id);
  const body = bodyOf(req);
  const fields = timeFields(body, { partial: true });
  let projectId = report.projectId;
  const requestedProject = optId(body, 'projectId');
  if (requestedProject && requestedProject !== report.projectId) {
    requireProjectAccess(data, user, requestedProject);
    projectId = requestedProject;
  }
  const userId = resolveReportUser(data, user, projectId,
    isManager(user) ? (optId(body, 'userId') || report.userId) : report.userId);
  const status = optEnum(body, 'status', TIME_STATUSES) ?? report.status;
  assertTimeStatusAllowed(user, userId, status);
  Object.assign(report, fields, { projectId, userId, status, updatedAt: nowIso() });
  await writeData(data);
  res.json(report);
}));

app.delete('/api/timeReports/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const report = findReportForWrite(data, user, req.params.id);
  data.timeReports = data.timeReports.filter((r) => r.id !== report.id);
  await writeData(data);
  res.json({ ok: true });
}));

app.put('/api/timeReports/:id/status', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const report = data.timeReports.find((r) => r.id === req.params.id);
  if (!report || !canAccessProject(user, report.projectId)) throw notFound('Tidsrapporten hittades inte');
  const status = optEnum(bodyOf(req), 'status', TIME_STATUSES);
  if (!status) throw badRequest('Ogiltig status');
  if (status === 'godkand' || status === 'avvisad') {
    assertTimeStatusAllowed(user, report.userId, status);
  } else if (!isManager(user) && report.userId !== user.id) {
    throw forbidden('Du kan bara ändra status på dina egna tidsrapporter');
  }
  if (report.status === 'godkand' && status !== 'godkand' && !isAdmin(user)) {
    throw new HttpError(409, 'Godkända tidsrapporter kan inte ändras');
  }
  report.status = status;
  report.updatedAt = nowIso();
  await writeData(data);
  res.json(report);
}));

app.post('/api/timeReports/submit-week', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const body = bodyOf(req);
  const requestedUserId = optId(body, 'userId');
  const userId = isManager(user) && requestedUserId ? requestedUserId : user.id;
  const anchorIso = optDate(body, 'anchorIso', { allowEmpty: false });
  if (!anchorIso) throw badRequest('anchorIso krävs');
  const start = new Date(`${anchorIso}T12:00:00`);
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  for (const report of data.timeReports) {
    const date = new Date(`${report.date}T12:00:00`);
    if (report.userId === userId && date >= start && date < end && report.status === 'utkast'
      && canAccessProject(user, report.projectId)) {
      report.status = 'inskickad';
      report.updatedAt = nowIso();
    }
  }
  await writeData(data);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------
// Safety inspections (skyddsrond)
// ------------------------------------------------------------------

const inspectionFinished = (inspection) => ['klar', 'signerad'].includes(inspection.status);

function resolveInspector(data, actor, projectId, requestedId) {
  const inspectorId = isManager(actor) && requestedId ? requestedId : actor.id;
  const target = data.users.find((u) => u.id === inspectorId);
  if (!target || target.active === false) throw badRequest('Utföraren hittades inte');
  if (target.role === 'klient') throw badRequest('Klient kan inte utföra skyddsrond');
  if (!isAdmin(target) && !canAccessProject(target, projectId) && target.id !== actor.id) {
    throw badRequest('Utföraren har inte tillgång till projektet');
  }
  return target.id;
}

app.get('/api/inspections', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  res.json(data.inspections.filter((i) => canAccessProject(user, i.projectId)));
}));

app.post('/api/inspections', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const body = bodyOf(req);
  const projectId = reqString(body, 'projectId', { max: 200 });
  requireProjectAccess(data, user, projectId);
  const templateId = reqString(body, 'templateId', { max: 200 });
  const template = data.templates.find((t) => t.id === templateId);
  if (!template) throw badRequest('Mallen hittades inte');
  const date = optDate(body, 'date', { allowEmpty: false });
  if (!date) throw badRequest('Datum krävs');
  const item = {
    id: genId('insp'),
    templateId,
    templateName: template.name,
    projectId,
    date,
    title: optString(body, 'title', { max: 300 }) || template.name,
    inspectorId: resolveInspector(data, user, projectId, optId(body, 'inspectorId')),
    status: 'pagaende',
    items: (template.items ?? []).map((entry) => ({
      id: genId('item'),
      group: entry.group ?? '',
      label: entry.label ?? '',
      ...(entry.ref ? { ref: entry.ref } : {}),
      result: null,
      note: '',
      action: '',
      responsible: '',
      dueDate: '',
      resolved: false,
    })),
    createdBy: user.id,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  data.inspections.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

function findInspection(data, user, id) {
  const inspection = data.inspections.find((i) => i.id === id);
  if (!inspection || !canAccessProject(user, inspection.projectId)) {
    throw notFound('Skyddsronden hittades inte');
  }
  return inspection;
}

app.put('/api/inspections/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireManager(user);
  const inspection = findInspection(data, user, req.params.id);
  if (inspectionFinished(inspection)) throw new HttpError(409, 'Signerade ronder kan inte ändras');
  const body = bodyOf(req);
  const title = optString(body, 'title', { max: 300, allowEmpty: false });
  if (title !== undefined) inspection.title = title;
  const date = optDate(body, 'date', { allowEmpty: false });
  if (date !== undefined) inspection.date = date;
  const inspectorId = optId(body, 'inspectorId');
  if (inspectorId) inspection.inspectorId = resolveInspector(data, user, inspection.projectId, inspectorId);
  inspection.updatedAt = nowIso();
  await writeData(data);
  res.json(inspection);
}));

app.delete('/api/inspections/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireManager(user);
  const inspection = findInspection(data, user, req.params.id);
  if (inspectionFinished(inspection)) throw new HttpError(409, 'Signerade ronder kan inte tas bort');
  for (const item of inspection.items ?? []) delete data.photos[`inspection-item:${item.id}`];
  data.inspections = data.inspections.filter((i) => i.id !== inspection.id);
  await writeData(data);
  res.json({ ok: true });
}));

function findInspectionItemForWrite(data, user, inspectionId, itemId) {
  requireWriter(user);
  const inspection = findInspection(data, user, inspectionId);
  if (inspectionFinished(inspection)) throw new HttpError(409, 'Signerade ronder kan inte ändras');
  const item = (inspection.items ?? []).find((i) => i.id === itemId);
  if (!item) throw notFound('Kontrollpunkten hittades inte');
  return { inspection, item };
}

app.put('/api/inspections/:id/items/:itemId', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const { inspection, item } = findInspectionItemForWrite(data, user, req.params.id, req.params.itemId);
  const body = bodyOf(req);
  if ('result' in body) {
    if (body.result === null || body.result === '') item.result = null;
    else item.result = optEnum(body, 'result', INSPECTION_RESULTS);
  }
  for (const key of ['note', 'action']) {
    const value = optString(body, key, { max: 2000 });
    if (value !== undefined) item[key] = value;
  }
  const responsible = optId(body, 'responsible');
  if (responsible !== undefined) {
    if (responsible && !data.users.some((u) => u.id === responsible && u.active !== false)) {
      throw badRequest('Ansvarig användare hittades inte');
    }
    item.responsible = responsible;
  }
  const dueDate = optDate(body, 'dueDate');
  if (dueDate !== undefined) item.dueDate = dueDate;
  const resolved = optBool(body, 'resolved');
  if (resolved !== undefined) item.resolved = resolved;
  inspection.updatedAt = nowIso();
  await writeData(data);
  res.json(item);
}));

app.post('/api/inspections/:id/items/:itemId/resolve', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const { inspection, item } = findInspectionItemForWrite(data, user, req.params.id, req.params.itemId);
  item.resolved = true;
  inspection.updatedAt = nowIso();
  await writeData(data);
  res.json(item);
}));

app.post('/api/inspections/:id/sign', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireManager(user);
  const inspection = findInspection(data, user, req.params.id);
  if (inspectionFinished(inspection)) throw new HttpError(409, 'Ronden är redan signerad');
  const incomplete = (inspection.items ?? []).some((item) => !item.result
    || (item.result === 'avvikelse'
      && (!String(item.note ?? '').trim() || !String(item.action ?? '').trim()
        || !item.responsible || !item.dueDate)));
  if (incomplete) {
    throw badRequest('Alla punkter måste vara besvarade och avvikelser dokumenterade');
  }
  inspection.status = 'signerad';
  inspection.signedBy = user.id;
  inspection.signedAt = nowIso();
  inspection.updatedAt = nowIso();
  await writeData(data);
  res.json(inspection);
}));

// ------------------------------------------------------------------
// Photos (data URLs in JSON; scoped to their entry/inspection item)
// ------------------------------------------------------------------

app.get('/api/photos/:entityType/:entityId', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const resolved = resolvePhotoEntity(data, user, req.params.entityType, req.params.entityId);
  if (!resolved.visible) throw notFound('Hittades inte');
  res.json(data.photos[`${req.params.entityType}:${req.params.entityId}`] ?? []);
}));

app.post('/api/photos/:entityType/:entityId', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const resolved = resolvePhotoEntity(data, user, req.params.entityType, req.params.entityId);
  if (!resolved.visible) throw notFound('Hittades inte');
  if (resolved.kind === 'entry' && resolved.entry.locked) throw new HttpError(409, 'Inlägget är låst');
  if (resolved.kind === 'inspection-item' && inspectionFinished(resolved.inspection)) {
    throw new HttpError(409, 'Signerade ronder kan inte ändras');
  }
  const body = bodyOf(req);
  const { dataUrl, mime, bytes } = validateDataUrl(body.dataUrl, { mimes: IMAGE_MIMES, maxBytes: MAX_PHOTO_BYTES });
  const declaredType = optString(body, 'type', { max: 100 });
  if (declaredType && declaredType.toLowerCase() !== mime) throw badRequest('Filtypen stämmer inte');
  const key = `${req.params.entityType}:${req.params.entityId}`;
  if (!Array.isArray(data.photos[key])) data.photos[key] = [];
  const photo = {
    id: genId('ph'),
    dataUrl,
    name: optString(body, 'name', { max: 300 }) ?? '',
    type: mime,
    size: bytes,
    uploadedBy: user.id,
    createdAt: nowIso(),
  };
  data.photos[key].unshift(photo);
  await writeData(data);
  res.status(201).json(photo);
}));

app.delete('/api/photos/:entityType/:entityId/:photoId', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const resolved = resolvePhotoEntity(data, user, req.params.entityType, req.params.entityId);
  if (!resolved.visible) throw notFound('Hittades inte');
  const key = `${req.params.entityType}:${req.params.entityId}`;
  const photo = (data.photos[key] ?? []).find((p) => p.id === req.params.photoId);
  if (!photo) throw notFound('Fotot hittades inte');
  const ownerId = resolved.kind === 'entry' ? resolved.entry.authorId : resolved.inspection.inspectorId;
  if (!isManager(user) && photo.uploadedBy !== user.id && ownerId !== user.id) {
    throw forbidden('Du kan bara ta bort dina egna foton');
  }
  data.photos[key] = data.photos[key].filter((p) => p.id !== photo.id);
  await writeData(data);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------
// Drawings: canonical flat shape (see normalizeDrawing). The legacy
// nested { projectId, file: {...} } upload shape is still accepted and
// normalized; category/uploadedBy/uploadedAt are always server-set.
// ------------------------------------------------------------------

const DRAWING_MIMES = [
  'application/pdf', 'application/octet-stream', 'application/x-step',
  'application/ifc', 'application/dxf', 'image/vnd.dwg', 'image/vnd.dxf',
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
];

// Extension -> acceptable data-URL MIME types. Browsers report no/odd
// types for IFC/DWG/DXF, so octet-stream is accepted for those, but a
// PDF name with an image payload (or vice versa) is a mismatch.
const DRAWING_EXT_MIMES = {
  pdf: ['application/pdf'],
  ifc: ['application/octet-stream', 'application/x-step', 'application/ifc'],
  dwg: ['application/octet-stream', 'image/vnd.dwg'],
  dxf: ['application/octet-stream', 'application/dxf', 'image/vnd.dxf'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  gif: ['image/gif'],
  webp: ['image/webp'],
};

function drawingFileFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('Ogiltig fil');
  const name = reqString(raw, 'name', { max: 300 });
  const { dataUrl, mime, bytes } = validateDataUrl(raw.dataUrl, {
    mimes: DRAWING_MIMES, maxBytes: MAX_DRAWING_BYTES,
  });
  const declaredType = (optString(raw, 'type', { max: 100 }) ?? '').toLowerCase();
  if (declaredType && declaredType !== mime
    && declaredType !== 'application/octet-stream' && mime !== 'application/octet-stream') {
    throw badRequest('Filtypen stämmer inte');
  }
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  const allowedForExt = DRAWING_EXT_MIMES[ext];
  if (!allowedForExt) throw badRequest('Filtypen stöds inte. Tillåtna format: PDF, IFC, DWG, DXF, PNG, JPG, GIF, WEBP');
  if (!allowedForExt.includes(mime)) throw badRequest('Filtypen stämmer inte med filnamnet');
  // Stored size is the actual decoded size, not the client-declared one.
  return { dataUrl, name, type: mime, size: bytes, category: drawingCategory(name, mime) };
}

app.get('/api/drawings', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  res.json(data.drawings.filter((d) => drawingVisible(user, d)).map(normalizeDrawing));
}));

app.post('/api/drawings', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const body = bodyOf(req);
  const projectId = optString(body, 'projectId', { max: 200 });
  if (!projectId || projectId === 'all') {
    throw badRequest('Välj ett projekt för filen');
  }
  requireProjectAccess(data, user, projectId);
  const rawFile = body.file !== undefined ? body.file : body;
  const item = {
    id: genId('drw'),
    projectId,
    ...drawingFileFields(rawFile),
    uploadedBy: user.id,
    uploadedAt: nowIso(),
  };
  data.drawings.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

function findDrawingForWrite(data, user, id) {
  const index = data.drawings.findIndex((d) => d.id === id);
  const drawing = index >= 0 ? data.drawings[index] : null;
  if (!drawing || !drawingVisible(user, drawing)) throw notFound('Filen hittades inte');
  requireWriter(user);
  if (!isManager(user) && drawing.uploadedBy !== user.id) {
    throw forbidden('Du kan bara ändra dina egna filer');
  }
  return { drawing, index };
}

app.put('/api/drawings/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const { drawing, index } = findDrawingForWrite(data, user, req.params.id);
  const body = bodyOf(req);
  // Normalize in place so legacy nested records are rewritten flat.
  const item = normalizeDrawing(drawing);
  const projectId = optId(body, 'projectId');
  if (projectId !== undefined && projectId !== item.projectId) {
    if (!projectId || projectId === 'all') throw badRequest('Välj ett projekt för filen');
    requireProjectAccess(data, user, projectId);
    item.projectId = projectId;
  }
  const name = optString(body, 'name', { max: 300, allowEmpty: false });
  if (name !== undefined) {
    item.name = name;
    item.category = drawingCategory(name, item.type);
  }
  // Client-supplied category is ignored; it is derived server-side.
  item.updatedAt = nowIso();
  data.drawings[index] = item;
  await writeData(data);
  res.json(item);
}));

app.delete('/api/drawings/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const { drawing } = findDrawingForWrite(data, user, req.params.id);
  data.drawings = data.drawings.filter((d) => d.id !== drawing.id);
  await writeData(data);
  res.json({ ok: true });
}));

// ------------------------------------------------------------------
// Fika / to-do items
// ------------------------------------------------------------------

function fikaFields(data, user, body, { partial = false } = {}) {
  const out = {};
  const title = partial ? optString(body, 'title', { max: 300, allowEmpty: false }) : reqString(body, 'title', { max: 300 });
  if (title !== undefined) out.title = title;
  const description = optString(body, 'description', { max: 5000 });
  if (description !== undefined) out.description = description;
  const assignedTo = optId(body, 'assignedTo');
  if (assignedTo !== undefined) {
    if (assignedTo && !data.users.some((u) => u.id === assignedTo && u.active !== false)) {
      throw badRequest('Ansvarig användare hittades inte');
    }
    out.assignedTo = assignedTo;
  }
  const projectId = optId(body, 'projectId');
  if (projectId !== undefined) {
    if (projectId) requireProjectAccess(data, user, projectId);
    out.projectId = projectId;
  }
  const deadline = optDate(body, 'deadline');
  if (deadline !== undefined) out.deadline = deadline;
  if ('image' in body && body.image !== undefined) {
    out.image = body.image === null
      ? null
      : validateDataUrl(body.image, { mimes: IMAGE_MIMES, maxBytes: MAX_PHOTO_BYTES, field: 'image' }).dataUrl;
  }
  const done = optBool(body, 'done');
  if (done !== undefined) out.done = done;
  return out;
}

app.get('/api/fika', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  res.json(data.fika.filter((f) => fikaVisible(user, f)));
}));

app.post('/api/fika', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  requireWriter(user);
  const item = {
    description: '', assignedTo: '', projectId: '', deadline: '', image: null, done: false,
    ...fikaFields(data, user, bodyOf(req)),
    id: genId('fika'),
    createdBy: user.id,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  data.fika.push(item);
  await writeData(data);
  res.status(201).json(item);
}));

function findFikaForWrite(data, user, id, { toggle = false } = {}) {
  const item = data.fika.find((f) => f.id === id);
  if (!item || !fikaVisible(user, item)) throw notFound('Uppgiften hittades inte');
  const allowed = isAdmin(user) || item.createdBy === user.id || item.assignedTo === user.id
    || (toggle && isManager(user) && (!item.projectId || canAccessProject(user, item.projectId)));
  if (!allowed) throw forbidden('Du kan bara ändra dina egna uppgifter');
  return item;
}

app.put('/api/fika/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const item = findFikaForWrite(data, user, req.params.id);
  Object.assign(item, fikaFields(data, user, bodyOf(req), { partial: true }), { updatedAt: nowIso() });
  await writeData(data);
  res.json(item);
}));

app.delete('/api/fika/:id', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const item = findFikaForWrite(data, user, req.params.id);
  data.fika = data.fika.filter((f) => f.id !== item.id);
  await writeData(data);
  res.json({ ok: true });
}));

app.post('/api/fika/:id/toggle', requireAuth, wrap(async (req, res) => {
  const data = await readData();
  const user = actorOf(data, req);
  const item = findFikaForWrite(data, user, req.params.id, { toggle: true });
  item.done = !item.done;
  item.updatedAt = nowIso();
  await writeData(data);
  res.json(item);
}));

// ------------------------------------------------------------------
// 404 + error handling, startup
// ------------------------------------------------------------------

app.use('/api', (_req, res) => res.status(404).json({ error: 'Hittades inte' }));

// eslint-disable-next-line no-unused-vars
app.use((error, _req, res, _next) => {
  if (res.headersSent) return;
  if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
  if (error?.type === 'entity.too.large') return res.status(413).json({ error: 'Begäran är för stor' });
  if (error instanceof SyntaxError && 'body' in error) return res.status(400).json({ error: 'Ogiltig JSON' });
  console.error(error);
  return res.status(500).json({ error: 'Serverfel' });
});

await initializeData();
const server = app.listen(PORT, HOST, () => {
  const address = server.address();
  console.log(`Bygglogg körs på http://${HOST}:${address.port}`);
});
