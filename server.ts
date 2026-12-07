import 'dotenv/config';
import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type {
  EmergencyCategory,
  IncidentStatus,
  StructuredAddress,
  UserRole
} from './src/types/index.ts';
import { BANGLADESH_DISTRICTS } from './src/data/bangladeshData.ts';
import { calculateHaversineDistance } from './src/utils/geo.ts';
import { buildBangladeshQueryVariants, isValidCoordinatePair } from './src/utils/geolocation.ts';
import {
  sanitizePlainText,
  SlidingWindowRateLimiter,
  validateMediaUpload
} from './src/utils/security.ts';
import {
  isEnvAdminPasscodeConfigured,
  issueSessionToken,
  revokeSessionToken,
  verifyEnvAdminPasscode,
  verifySessionToken,
  type AuthSessionUser
} from './server/auth.ts';
import {
  addSafePersonRecord,
  assignIncidentTeam,
  authenticateUserRecord,
  claimInitialSuperAdminRecord,
  createEmergencyRecord,
  createStaffAccountRecord,
  getAuthStatusRecord,
  listStaffAccountsRecord,
  listSystemAuditLogsRecord,
  markNotificationReadRecord,
  readState,
  registerCitizenRecord,
  sanitizeIncidentForRole,
  sanitizeSafePersonForRole,
  transitionIncidentStatus,
  updateEmergencyDetails,
  updateEmergencyLiveLocation,
  updateStaffAccountRecord,
  verifyIncidentRecord
} from './server/store.ts';
import { getDatabaseSummary, getMysqlStatus } from './server/db.ts';

const PORT = Number(process.env.PORT) || 3000;
const UPLOADS_DIR = path.resolve(process.cwd(), 'uploads');
const IS_PROD = process.env.NODE_ENV === 'production';

const sosRateLimiter = new SlidingWindowRateLimiter(15, 5 * 60 * 1000);
const uploadRateLimiter = new SlidingWindowRateLimiter(25, 5 * 60 * 1000);
const authRateLimiter = new SlidingWindowRateLimiter(8, 5 * 60 * 1000);
const trackRateLimiter = new SlidingWindowRateLimiter(20, 5 * 60 * 1000);
const safePeopleRateLimiter = new SlidingWindowRateLimiter(10, 5 * 60 * 1000);
const notificationRateLimiter = new SlidingWindowRateLimiter(30, 60 * 1000);
const geocodeRateLimiter = new SlidingWindowRateLimiter(45, 60 * 1000);

const GEOCODER_BASE_URL = (
  process.env.RESQ_GEOCODER_BASE_URL || 'https://nominatim.openstreetmap.org'
).replace(/\/+$/, '');
const OVERPASS_URL =
  process.env.RESQ_OVERPASS_URL || 'https://overpass-api.de/api/interpreter';

interface GeocodeCacheEntry {
  expiresAt: number;
  data: unknown;
}
const MAX_GEOCODE_CACHE_ENTRIES = 500;
const geocodeCache = new Map<string, GeocodeCacheEntry>();
let lastNominatimCallMs = 0;

function setGeocodeCache(key: string, ttlMs: number, data: unknown) {
  const now = Date.now();
  if (!geocodeCache.has(key) && geocodeCache.size >= MAX_GEOCODE_CACHE_ENTRIES) {
    for (const [k, entry] of geocodeCache.entries()) {
      if (entry.expiresAt <= now) {
        geocodeCache.delete(k);
      }
      if (geocodeCache.size < MAX_GEOCODE_CACHE_ENTRIES) break;
    }
    if (geocodeCache.size >= MAX_GEOCODE_CACHE_ENTRIES) {
      const oldest = geocodeCache.keys().next().value;
      if (oldest !== undefined) geocodeCache.delete(oldest);
    }
  }
  geocodeCache.set(key, { expiresAt: now + ttlMs, data });
}

interface NominatimItem {
  place_id?: number | string;
  display_name?: string;
  lat?: string;
  lon?: string;
  type?: string;
  class?: string;
  name?: string;
  namedetails?: Record<string, string>;
  address?: Record<string, string>;
}

function extractStructuredAddress(address?: Record<string, string>): StructuredAddress | undefined {
  if (!address || typeof address !== 'object') return undefined;
  const result: StructuredAddress = {};
  if (address.house_number) result.houseNumber = address.house_number;
  if (address.road || address.pedestrian || address.footway) {
    result.road = address.road || address.pedestrian || address.footway;
  }
  if (address.neighbourhood || address.quarter || address.suburb || address.residential) {
    result.neighborhood =
      address.neighbourhood || address.quarter || address.suburb || address.residential;
  }
  if (address.city_district || address.village || address.hamlet) {
    result.locality = address.city_district || address.village || address.hamlet;
  }
  if (address.town || address.city || address.municipality || address.county) {
    result.upazila = address.town || address.city || address.municipality || address.county;
  }
  if (address.state_district || address.county) {
    result.district = address.state_district || address.county;
  }
  if (address.state) {
    result.division = address.state.replace(/\s+Division$/i, '').trim();
  }
  if (address.postcode) {
    result.postalCode = address.postcode;
  }
  if (address.country) {
    result.country = address.country;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function extractBilingualNames(item: NominatimItem): {
  primaryName: string;
  altName?: string;
  nameEn?: string;
  nameBn?: string;
} {
  const nd = item.namedetails || {};
  const nameEn = nd['name:en'] || undefined;
  const nameBn = nd['name:bn'] || undefined;
  const rawName = item.name || nd.name || item.display_name?.split(',')[0]?.trim() || 'Location';
  const altName =
    nameBn && nameBn !== rawName
      ? nameBn
      : nameEn && nameEn !== rawName
        ? nameEn
        : undefined;
  return {
    primaryName: rawName,
    altName,
    nameEn: nameEn || rawName,
    nameBn
  };
}

function formatOsmCategory(item: NominatimItem): string {
  const raw = item.type || item.class || 'place';
  return raw
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

async function fetchNominatimJson(url: string): Promise<unknown | null> {
  const now = Date.now();
  const elapsed = now - lastNominatimCallMs;
  if (elapsed < 1050) {
    await new Promise((r) => setTimeout(r, 1050 - elapsed));
  }
  lastNominatimCallMs = Date.now();

  try {
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'RESQ-Bangladesh-Academic-SDP/1.0 (https://github.com/SayemSamir/ResQ-Bangladesh)',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(5500)
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

const VALID_STATUSES: IncidentStatus[] = [
  'PENDING',
  'VERIFIED',
  'ASSIGNED',
  'ACCEPTED',
  'IN_PROGRESS',
  'RESOLVED',
  'CANCELLED',
  'REJECTED'
];

function resolveAuthenticatedSession(req: express.Request): AuthSessionUser | null {
  return verifySessionToken(req.headers.authorization);
}

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function buildAllowedOrigins(req: express.Request): Set<string> {
  const allowed = new Set<string>([
    `http://localhost:${PORT}`,
    `http://127.0.0.1:${PORT}`
  ]);

  const appUrlRaw = (process.env.APP_URL || '').trim();
  if (appUrlRaw) {
    const normalized = normalizeOrigin(appUrlRaw);
    if (normalized) allowed.add(normalized);
  }

  const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  const forwardedHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0].trim()
      : '';
  const forwardedProto =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0].trim()
      : '';

  for (const h of [host, forwardedHost]) {
    if (!h || !/^[a-zA-Z0-9._:-]+$/.test(h)) continue;
    allowed.add(`https://${h}`);
    allowed.add(`http://${h}`);
    if (forwardedProto === 'http' || forwardedProto === 'https') {
      allowed.add(`${forwardedProto}://${h}`);
    }
  }
  return allowed;
}

function handleDomainError(res: express.Response, err: unknown, fallbackMessage: string) {
  const msg = err instanceof Error ? err.message : fallbackMessage;
  if (msg === 'NOT_FOUND' || msg === 'TEAM_NOT_FOUND') {
    res.status(404).json({ error: `${msg.replace(/_/g, ' ').toLowerCase()}.` });
    return;
  }
  if (msg.startsWith('FORBIDDEN') || /authorization|permission/i.test(msg)) {
    const clean = msg.includes(':') ? msg.split(':').slice(1).join(':').trim() : msg;
    res.status(403).json({ error: clean || 'Access denied for current role.' });
    return;
  }
  res.status(400).json({ error: msg || fallbackMessage });
}

export async function createResqApp() {
  await fs.mkdir(UPLOADS_DIR, { recursive: true, mode: 0o700 });
  await readState();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security Headers & Strict Origin/CORS Validation
  app.use((req, res, next) => {
    const scriptSrc = IS_PROD ? "'self'" : "'self' 'unsafe-inline' 'unsafe-eval'";
    // Dev only: allow the Vite HMR websocket, otherwise the browser console
    // shows a CSP error and hot-reload never connects on localhost.
    const connectSrc = IS_PROD ? "'self'" : "'self' ws://localhost:* wss://localhost:*";
    const csp = [
      "default-src 'self'",
      `script-src ${scriptSrc}`,
      "style-src 'self' 'unsafe-inline' https://unpkg.com https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://tile.openstreetmap.org",
      "media-src 'self' blob: data:",
      `connect-src ${connectSrc}`,
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'self' https:"
    ].join('; ');

    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=(self)');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');

    const forwardedProto = req.headers['x-forwarded-proto'];
    if (IS_PROD && (req.secure || forwardedProto === 'https')) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (originHeader) {
      const allowedOrigins = buildAllowedOrigins(req);
      const isAllowedOrigin = allowedOrigins.has(originHeader);
      if (isAllowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', originHeader);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      } else if (
        req.method === 'OPTIONS' ||
        (req.path.startsWith('/api/') &&
          (req.method !== 'GET' || Boolean(req.headers.authorization)))
      ) {
        res.status(403).json({ error: 'Cross-origin request denied.' });
        return;
      }
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  });

  app.use(express.json({ limit: '6mb' }));

  app.get('/api/health', (_req, res) => {
    const db = getMysqlStatus();
    res.json({
      status: 'ok',
      service: 'RESQ Bangladesh API',
      timestamp: new Date().toISOString(),
      database: {
        name: db.database,
        engine: 'MySQL/MariaDB (XAMPP)',
        host: db.host,
        port: db.port,
        enabled: db.enabled,
        connection: db.status
      }
    });
  });

  // Database name + table row counts (no record contents) — handy for demos.
  app.get('/api/db/status', async (_req, res) => {
    try {
      const summary = await getDatabaseSummary();
      res.json({ ...summary, connection: getMysqlStatus() });
    } catch {
      res.status(500).json({ error: 'Failed to inspect database status.' });
    }
  });

  // --- Authentication & Session Management ---
  app.get('/api/auth/status', async (_req, res) => {
    try {
      const status = await getAuthStatusRecord();
      res.json(status);
    } catch {
      res.status(500).json({ error: 'Failed to inspect authentication status.' });
    }
  });

  app.post('/api/auth/claim-admin', async (req, res) => {
    const ip = getClientIp(req);
    const limit = authRateLimiter.check(`claim:${ip}`);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many authentication attempts. Try again in ${limit.retryAfterSeconds}s.`
      });
      return;
    }

    try {
      const body = req.body || {};
      const user = await claimInitialSuperAdminRecord({
        name: body.name,
        email: body.email,
        password: body.password
      });
      const session = issueSessionToken(user);
      res.status(201).json({ user, token: session.token, expiresAt: session.expiresAt });
    } catch (err) {
      handleDomainError(res, err, 'Failed to claim Super Admin account.');
    }
  });

  app.post('/api/auth/register', async (req, res) => {
    const ip = getClientIp(req);
    const limit = authRateLimiter.check(`register:${ip}`);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many registration attempts. Try again in ${limit.retryAfterSeconds}s.`
      });
      return;
    }

    try {
      const body = req.body || {};
      const user = await registerCitizenRecord({
        name: body.name,
        email: body.email,
        password: body.password
      });
      const session = issueSessionToken(user);
      res.status(201).json({ user, token: session.token, expiresAt: session.expiresAt });
    } catch (err) {
      handleDomainError(res, err, 'Unable to register account.');
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    const ip = getClientIp(req);
    const limit = authRateLimiter.check(`login:${ip}`);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many sign-in attempts. Please wait ${limit.retryAfterSeconds}s before trying again.`
      });
      return;
    }

    try {
      const body = req.body || {};
      if (typeof body.passcode === 'string' && body.passcode.trim().length > 0) {
        if (!isEnvAdminPasscodeConfigured()) {
          res.status(403).json({
            error: 'Server command passcode login is not configured.'
          });
          return;
        }
        if (!verifyEnvAdminPasscode(body.passcode)) {
          res.status(401).json({ error: 'Invalid command passcode.' });
          return;
        }
        const user: AuthSessionUser = {
          id: 'ENV-ADMIN',
          name: 'Command Administrator',
          email: 'command@resq.bd.local',
          role: 'super_admin'
        };
        const session = issueSessionToken(user);
        res.json({ user, token: session.token, expiresAt: session.expiresAt });
        return;
      }

      const email = typeof body.email === 'string' ? body.email : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const user = await authenticateUserRecord(email, password);
      if (!user) {
        res.status(401).json({ error: 'Invalid email or password.' });
        return;
      }
      const session = issueSessionToken(user);
      res.json({ user, token: session.token, expiresAt: session.expiresAt });
    } catch {
      res.status(500).json({ error: 'Sign-in failed.' });
    }
  });

  app.get('/api/auth/me', (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    res.json({ user: session });
  });

  app.post('/api/auth/logout', (req, res) => {
    revokeSessionToken(req.headers.authorization);
    res.json({ ok: true });
  });

  // --- Super Admin Account Provisioning & Audit Logs ---
  app.get('/api/ops/accounts', async (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    if (session.role !== 'super_admin') {
      res.status(403).json({ error: 'Super Admin privileges required.' });
      return;
    }
    const accounts = await listStaffAccountsRecord();
    res.json({ accounts });
  });

  app.post('/api/ops/accounts', async (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    try {
      const body = req.body || {};
      const account = await createStaffAccountRecord(session, {
        name: body.name,
        email: body.email,
        password: body.password,
        role: body.role as UserRole
      });
      res.status(201).json({ account });
    } catch (err) {
      handleDomainError(res, err, 'Failed to create staff account.');
    }
  });

  app.patch('/api/ops/accounts/:id', async (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    try {
      const body = req.body || {};
      const account = await updateStaffAccountRecord(session, req.params.id, {
        accountStatus: body.accountStatus,
        role: body.role
      });
      res.json({ account });
    } catch (err) {
      handleDomainError(res, err, 'Failed to update staff account.');
    }
  });

  app.get('/api/ops/audit-logs', async (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Sign in required.' });
      return;
    }
    if (session.role !== 'super_admin' && session.role !== 'district_admin') {
      res.status(403).json({ error: 'Administrator privileges required to view audit logs.' });
      return;
    }
    const logs = await listSystemAuditLogsRecord(120);
    res.json({ logs });
  });

  // --- Bootstrap State (Server-Verified Role Masking) ---
  app.get('/api/bootstrap', async (req, res) => {
    try {
      const session = resolveAuthenticatedSession(req);
      const role: UserRole = session?.role || 'citizen';
      const isPrivilegedStaff = role !== 'citizen';
      const state = await readState();

      res.json({
        incidents: state.incidents.map((inc) => sanitizeIncidentForRole(inc, role, false)),
        rescueTeams: state.rescueTeams,
        shelters: state.shelters,
        hospitals: state.hospitals,
        alerts: state.alerts,
        safePeople: state.safePeople.map((p) => sanitizeSafePersonForRole(p, role)),
        notifications: state.notifications,
        deliveryLogs: isPrivilegedStaff ? state.deliveryLogs.slice(0, 50) : []
      });
    } catch {
      res.status(500).json({ error: 'Failed to load operational state.' });
    }
  });

  // --- Citizen SOS & Guest Tracking ---
  app.post('/api/emergencies', async (req, res) => {
    const ip = getClientIp(req);
    const limit = sosRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many SOS submissions from this network. Please wait ${limit.retryAfterSeconds}s or dial 999 directly.`
      });
      return;
    }

    try {
      const body = req.body || {};
      const result = await createEmergencyRecord({
        category: body.category as EmergencyCategory | undefined,
        lat: typeof body.lat === 'number' ? body.lat : null,
        lng: typeof body.lng === 'number' ? body.lng : null,
        accuracyMeters: typeof body.accuracyMeters === 'number' ? body.accuracyMeters : undefined,
        locationSource: body.locationSource,
        locationTimestamp: typeof body.locationTimestamp === 'string' ? body.locationTimestamp : undefined,
        formattedAddress: body.formattedAddress,
        structuredAddress: body.structuredAddress,
        landmark: body.landmark,
        nearbyLandmarkName: body.nearbyLandmarkName,
        nearbyLandmarkCategory: body.nearbyLandmarkCategory,
        nearbyLandmarkDistanceMeters:
          typeof body.nearbyLandmarkDistanceMeters === 'number'
            ? body.nearbyLandmarkDistanceMeters
            : undefined,
        district: body.district,
        upazila: body.upazila,
        division: body.division,
        description: body.description,
        affectedPeople: typeof body.affectedPeople === 'number' ? body.affectedPeople : undefined,
        hasInjured: Boolean(body.hasInjured),
        hasTrapped: Boolean(body.hasTrapped),
        specialNeeds: body.specialNeeds,
        reporterName: body.reporterName,
        reporterPhone: body.reporterPhone,
        emergencyContactPhone: body.emergencyContactPhone,
        isAnonymous: body.isAnonymous,
        isLiveTracking: Boolean(body.isLiveTracking)
      });

      res.status(201).json({
        incident: result.incident,
        trackingCode: result.trackingCode,
        deliveryLogs: result.deliveryLogs
      });
    } catch {
      res.status(400).json({ error: 'Unable to create emergency request.' });
    }
  });

  app.get('/api/emergencies/track', async (req, res) => {
    const ip = getClientIp(req);
    const limit = trackRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many tracking attempts. Please wait ${limit.retryAfterSeconds}s.`
      });
      return;
    }

    const id = sanitizePlainText(req.query.id, 40).toUpperCase();
    const code = sanitizePlainText(req.query.code, 16).toUpperCase();

    if (!id || !code) {
      res.status(400).json({ error: 'Both Emergency ID and Tracking Code are required.' });
      return;
    }

    const state = await readState();
    const inc = state.incidents.find((item) => item.id.toUpperCase() === id);
    if (!inc || !inc.trackingCode || inc.trackingCode.toUpperCase() !== code) {
      res.status(404).json({
        error: 'Emergency record not found or tracking code does not match.'
      });
      return;
    }

    const assignedTeam = inc.assignedTeamId
      ? state.rescueTeams.find((t) => t.id === inc.assignedTeamId) || null
      : null;

    res.json({
      incident: {
        ...inc,
        reporterPhone: inc.reporterPhone,
        emergencyContactPhone: inc.emergencyContactPhone
      },
      assignedTeam: assignedTeam
        ? {
            id: assignedTeam.id,
            name: assignedTeam.name,
            type: assignedTeam.type,
            baseDistrict: assignedTeam.baseDistrict,
            contactPhone: assignedTeam.contactPhone
          }
        : null,
      deliveryLogs: state.deliveryLogs.filter((d) => d.incidentId === inc.id)
    });
  });

  app.patch('/api/emergencies/:id/details', async (req, res) => {
    try {
      const session = resolveAuthenticatedSession(req);
      const role: UserRole = session?.role || 'citizen';
      const body = req.body || {};
      const updated = await updateEmergencyDetails(
        req.params.id,
        {
          trackingCode: typeof body.trackingCode === 'string' ? body.trackingCode : undefined,
          role
        },
        body
      );
      res.json({ incident: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ERROR';
      if (msg === 'NOT_FOUND') {
        res.status(404).json({ error: 'Emergency not found.' });
        return;
      }
      if (msg === 'FORBIDDEN') {
        res.status(403).json({ error: 'Valid tracking code or authorized staff login required.' });
        return;
      }
      res.status(400).json({ error: 'Failed to update emergency details.' });
    }
  });

  app.patch('/api/emergencies/:id/location', async (req, res) => {
    try {
      const session = resolveAuthenticatedSession(req);
      const role: UserRole = session?.role || 'citizen';
      const body = req.body || {};
      const updated = await updateEmergencyLiveLocation(
        req.params.id,
        {
          trackingCode: typeof body.trackingCode === 'string' ? body.trackingCode : undefined,
          role
        },
        {
          lat: typeof body.lat === 'number' ? body.lat : null,
          lng: typeof body.lng === 'number' ? body.lng : null,
          accuracyMeters: typeof body.accuracyMeters === 'number' ? body.accuracyMeters : undefined,
          locationSource: body.locationSource,
          formattedAddress: body.formattedAddress,
          structuredAddress: body.structuredAddress,
          nearbyLandmarkName: body.nearbyLandmarkName,
          nearbyLandmarkCategory: body.nearbyLandmarkCategory,
          nearbyLandmarkDistanceMeters:
            typeof body.nearbyLandmarkDistanceMeters === 'number'
              ? body.nearbyLandmarkDistanceMeters
              : undefined,
          isLiveTracking: Boolean(body.isLiveTracking)
        }
      );
      res.json({ incident: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ERROR';
      if (msg === 'NOT_FOUND') {
        res.status(404).json({ error: 'Emergency not found.' });
        return;
      }
      if (msg === 'FORBIDDEN') {
        res.status(403).json({ error: 'Valid tracking code or authorized staff login required.' });
        return;
      }
      res.status(400).json({ error: 'Failed to update live location.' });
    }
  });

  // --- Authenticated Operations Command Endpoints ---
  app.post('/api/emergencies/:id/verify', async (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Staff sign-in is required to verify incidents.' });
      return;
    }

    try {
      const updated = await verifyIncidentRecord(
        req.params.id,
        session.name,
        session.role
      );
      res.json({ incident: updated });
    } catch (err) {
      handleDomainError(res, err, 'Unable to verify incident.');
    }
  });

  app.post('/api/emergencies/:id/assign', async (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Staff sign-in is required to assign rescue teams.' });
      return;
    }

    try {
      const body = req.body || {};
      const teamId = sanitizePlainText(body.teamId, 40);
      if (!teamId) {
        res.status(400).json({ error: 'Rescue team ID is required.' });
        return;
      }
      const result = await assignIncidentTeam(
        req.params.id,
        teamId,
        session.role,
        session.name
      );
      res.json(result);
    } catch (err) {
      handleDomainError(res, err, 'Unable to assign rescue team.');
    }
  });

  app.patch('/api/emergencies/:id/status', async (req, res) => {
    const session = resolveAuthenticatedSession(req);
    if (!session) {
      res.status(401).json({ error: 'Staff sign-in is required to update dispatch status.' });
      return;
    }

    try {
      const body = req.body || {};
      const nextStatus = body.status;
      if (typeof nextStatus !== 'string' || !VALID_STATUSES.includes(nextStatus as IncidentStatus)) {
        res.status(400).json({ error: 'Invalid incident status value.' });
        return;
      }
      const updated = await transitionIncidentStatus(
        req.params.id,
        nextStatus as IncidentStatus,
        session.role,
        body.note,
        session.name
      );
      res.json({ incident: updated });
    } catch (err) {
      handleDomainError(res, err, 'Status update failed.');
    }
  });

  // --- Media Uploads ---
  app.post('/api/uploads', async (req, res) => {
    const ip = getClientIp(req);
    const limit = uploadRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({ error: `Upload rate limit reached. Try again in ${limit.retryAfterSeconds}s.` });
      return;
    }

    try {
      const { dataUrl, mimeType } = req.body || {};
      if (typeof dataUrl !== 'string' || !dataUrl.includes(',')) {
        res.status(400).json({ error: 'Invalid media payload.' });
        return;
      }

      const [header, base64Part] = dataUrl.split(',', 2);
      const headerMimeMatch = /^data:([^;]+);base64$/i.exec(header);
      const resolvedMime = mimeType || (headerMimeMatch ? headerMimeMatch[1] : '');
      const buffer = Buffer.from(base64Part, 'base64');

      const validation = validateMediaUpload(resolvedMime, buffer.byteLength);
      if (!validation.valid || !validation.ext || !validation.mediaType) {
        res.status(400).json({ error: validation.error || 'Invalid file.' });
        return;
      }

      const filename = `${crypto.randomUUID()}.${validation.ext}`;
      const targetPath = path.resolve(UPLOADS_DIR, filename);
      if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid storage path.' });
        return;
      }

      await fs.writeFile(targetPath, buffer, { mode: 0o600 });
      res.status(201).json({
        id: `MED-${crypto.randomUUID().slice(0, 8)}`,
        url: `/api/uploads/${filename}`,
        type: validation.mediaType,
        mimeType: resolvedMime
      });
    } catch {
      res.status(500).json({ error: 'Failed to store uploaded file.' });
    }
  });

  app.get('/api/uploads/:filename', async (req, res) => {
    const rawName = req.params.filename || '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|mp4|webm|mp3|ogg|m4a)$/i.test(rawName)) {
      res.status(400).json({ error: 'Invalid file request.' });
      return;
    }

    const safeName = path.basename(rawName);
    const resolved = path.resolve(UPLOADS_DIR, safeName);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid file request.' });
      return;
    }
    try {
      await fs.access(resolved);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.sendFile(resolved);
    } catch {
      res.status(404).json({ error: 'Media file not found.' });
    }
  });

  // --- Rate-Limited Geocoding Endpoints ---
  app.get('/api/geocode/reverse', async (req, res) => {
    const ip = getClientIp(req);
    const limit = geocodeRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({ error: `Geocode rate limit reached. Try again in ${limit.retryAfterSeconds}s.` });
      return;
    }

    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!isValidCoordinatePair(lat, lng)) {
      res.status(400).json({ error: 'Valid lat and lng parameters are required.' });
      return;
    }

    const cacheKey = `rev:${lat.toFixed(4)},${lng.toFixed(4)}`;
    const cached = geocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.data);
      return;
    }

    let nearestDist = BANGLADESH_DISTRICTS[0];
    let minKm = Infinity;
    for (const d of BANGLADESH_DISTRICTS) {
      const dist = calculateHaversineDistance(lat, lng, d.lat, d.lng);
      if (dist < minKm) {
        minKm = dist;
        nearestDist = d;
      }
    }

    const upstreamUrl = `${GEOCODER_BASE_URL}/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1&namedetails=1&accept-language=en,bn`;
    const nominatim = (await fetchNominatimJson(upstreamUrl)) as NominatimItem | null;

    if (nominatim?.display_name) {
      const structuredAddress = extractStructuredAddress(nominatim.address);
      const names = extractBilingualNames(nominatim);
      const payload = {
        formattedAddress: nominatim.display_name,
        structuredAddress,
        district: structuredAddress?.district || nearestDist.name,
        upazila: structuredAddress?.upazila || structuredAddress?.neighborhood || nearestDist.upazilas[0],
        division: structuredAddress?.division || nearestDist.division,
        nameEn: names.nameEn,
        nameBn: names.nameBn,
        source: 'nominatim'
      };
      setGeocodeCache(cacheKey, 15 * 60 * 1000, payload);
      res.json(payload);
      return;
    }

    const fallbackPayload = {
      formattedAddress: `Approximate area near ${nearestDist.name}, ${nearestDist.division} (~${minKm} km from district center)`,
      structuredAddress: undefined,
      district: nearestDist.name,
      upazila: nearestDist.upazilas[0],
      division: nearestDist.division,
      source: 'local_fallback'
    };
    setGeocodeCache(cacheKey, 2 * 60 * 1000, fallbackPayload);
    res.json(fallbackPayload);
  });

  app.get('/api/geocode/search', async (req, res) => {
    const ip = getClientIp(req);
    const limit = geocodeRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({ error: `Search rate limit reached. Try again in ${limit.retryAfterSeconds}s.` });
      return;
    }

    const q = sanitizePlainText(req.query.q, 140);
    if (q.length < 2) {
      res.json({ results: [] });
      return;
    }

    const cacheKey = `search:${q.toLowerCase()}`;
    const cached = geocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.data);
      return;
    }

    const variants = buildBangladeshQueryVariants(q);
    let upstream: NominatimItem[] | null = null;

    for (const variant of variants) {
      const upstreamUrl = `${GEOCODER_BASE_URL}/search?format=jsonv2&countrycodes=bd&limit=8&addressdetails=1&namedetails=1&accept-language=en,bn&q=${encodeURIComponent(
        variant
      )}`;
      const resJson = (await fetchNominatimJson(upstreamUrl)) as NominatimItem[] | null;
      if (resJson === null) {
        upstream = null;
        break;
      }
      upstream = resJson;
      if (Array.isArray(resJson) && resJson.length > 0) {
        break;
      }
    }

    if (upstream === null) {
      res.json({
        results: [],
        providerUnavailable: true,
        error: 'Location search service is temporarily unreachable. You can pick on map or enter address details below.'
      });
      return;
    }

    const results = upstream
      .filter((item) => isValidCoordinatePair(Number(item.lat), Number(item.lon)))
      .map((item) => {
        const structuredAddress = extractStructuredAddress(item.address);
        const names = extractBilingualNames(item);
        const area =
          structuredAddress?.neighborhood ||
          structuredAddress?.locality ||
          structuredAddress?.upazila ||
          '';
        const district = structuredAddress?.district || structuredAddress?.division || '';
        return {
          id: String(item.place_id || `${item.lat},${item.lon}`),
          label: item.display_name || names.primaryName,
          primaryName: names.primaryName,
          altName: names.altName,
          category: formatOsmCategory(item),
          area,
          upazila: structuredAddress?.upazila || '',
          district,
          lat: Number(Number(item.lat).toFixed(6)),
          lng: Number(Number(item.lon).toFixed(6)),
          structuredAddress,
          source: 'nominatim'
        };
      });

    const payload = { results };
    setGeocodeCache(cacheKey, 15 * 60 * 1000, payload);
    res.json(payload);
  });

  app.get('/api/geocode/nearby', async (req, res) => {
    const ip = getClientIp(req);
    const limit = geocodeRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({ error: `Nearby lookup rate limit reached. Try again in ${limit.retryAfterSeconds}s.` });
      return;
    }

    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!isValidCoordinatePair(lat, lng)) {
      res.status(400).json({ error: 'Valid lat and lng parameters are required.' });
      return;
    }

    const cacheKey = `nearby:${lat.toFixed(4)},${lng.toFixed(4)}`;
    const cached = geocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.data);
      return;
    }

    const overpassQuery = `[out:json][timeout:4];(node(around:1500,${lat},${lng})[amenity~"^(hospital|clinic|pharmacy|police|fire_station|school|college|marketplace|bus_station|place_of_worship)$"];way(around:1500,${lat},${lng})[amenity~"^(hospital|clinic|pharmacy|police|fire_station|school|college|marketplace|bus_station|place_of_worship)$"];node(around:1500,${lat},${lng})[railway="station"];);out center 25;`;

    interface NearbyLandmarkOut {
      id: string;
      name: string;
      nameEn?: string;
      nameBn?: string;
      category: string;
      lat: number;
      lng: number;
      distanceMeters: number;
    }

    let landmarks: NearbyLandmarkOut[] = [];
    let resolvedSource: 'overpass' | 'nominatim_nearby' | 'unavailable' = 'unavailable';

    try {
      const response = await fetch(OVERPASS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'RESQ-Bangladesh-Academic-SDP/1.0'
        },
        body: `data=${encodeURIComponent(overpassQuery)}`,
        signal: AbortSignal.timeout(3500)
      });

      if (response.ok) {
        const data = (await response.json()) as {
          elements?: Array<{
            id: number | string;
            type?: string;
            lat?: number;
            lon?: number;
            center?: { lat: number; lon: number };
            tags?: Record<string, string>;
          }>;
        };

        const seenNames = new Set<string>();
        landmarks = (Array.isArray(data.elements) ? data.elements : [])
          .map((el): NearbyLandmarkOut | null => {
            const tags = el.tags || {};
            const name = tags['name:en'] || tags.name || tags['name:bn'];
            const pLat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
            const pLng = typeof el.lon === 'number' ? el.lon : el.center?.lon;
            if (!name || !isValidCoordinatePair(pLat, pLng)) return null;
            const key = name.trim().toLowerCase();
            if (seenNames.has(key)) return null;
            seenNames.add(key);

            const rawCategory =
              tags.amenity || (tags.railway === 'station' ? 'railway_station' : 'landmark');
            const category = rawCategory
              .replace(/_/g, ' ')
              .replace(/\b\w/g, (c) => c.toUpperCase());
            const distanceMeters = Math.round(
              calculateHaversineDistance(lat, lng, pLat as number, pLng as number) * 1000
            );

            return {
              id: `${el.type || 'node'}-${el.id}`,
              name: tags.name || name,
              nameEn: tags['name:en'] || undefined,
              nameBn: tags['name:bn'] || undefined,
              category,
              lat: Number((pLat as number).toFixed(6)),
              lng: Number((pLng as number).toFixed(6)),
              distanceMeters
            };
          })
          .filter((item): item is NearbyLandmarkOut => item !== null)
          .sort((a, b) => a.distanceMeters - b.distanceMeters)
          .slice(0, 12);

        if (landmarks.length > 0) {
          resolvedSource = 'overpass';
        }
      }
    } catch {
      // Fall back to bounded Nominatim POI search below
    }

    if (landmarks.length === 0) {
      const delta = 0.018;
      const viewbox = `${(lng - delta).toFixed(5)},${(lat + delta).toFixed(5)},${(lng + delta).toFixed(5)},${(lat - delta).toFixed(5)}`;
      const poiTerms = ['hospital', 'school', 'mosque', 'bazar'];
      const seenNames = new Set<string>();
      const fallbackCollected: NearbyLandmarkOut[] = [];

      for (const term of poiTerms) {
        const nomUrl = `${GEOCODER_BASE_URL}/search?format=jsonv2&countrycodes=bd&bounded=1&viewbox=${encodeURIComponent(
          viewbox
        )}&limit=4&namedetails=1&accept-language=en,bn&q=${encodeURIComponent(term)}`;
        const items = (await fetchNominatimJson(nomUrl)) as NominatimItem[] | null;
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          const pLat = Number(item.lat);
          const pLng = Number(item.lon);
          if (!isValidCoordinatePair(pLat, pLng)) continue;
          const names = extractBilingualNames(item);
          const key = names.primaryName.trim().toLowerCase();
          if (seenNames.has(key)) continue;
          seenNames.add(key);

          const distanceMeters = Math.round(calculateHaversineDistance(lat, lng, pLat, pLng) * 1000);
          if (distanceMeters > 2500) continue;

          fallbackCollected.push({
            id: `nom-${item.place_id || `${pLat},${pLng}`}`,
            name: names.primaryName,
            nameEn: names.nameEn,
            nameBn: names.nameBn,
            category: formatOsmCategory(item),
            lat: Number(pLat.toFixed(6)),
            lng: Number(pLng.toFixed(6)),
            distanceMeters
          });
        }
      }

      if (fallbackCollected.length > 0) {
        landmarks = fallbackCollected
          .sort((a, b) => a.distanceMeters - b.distanceMeters)
          .slice(0, 12);
        resolvedSource = 'nominatim_nearby';
      }
    }

    const payload = { landmarks, source: resolvedSource };
    if (landmarks.length > 0) {
      setGeocodeCache(cacheKey, 15 * 60 * 1000, payload);
    }
    res.json(payload);
  });

  // --- Safe People Registry & Notifications ---
  app.post('/api/safe-people', async (req, res) => {
    const ip = getClientIp(req);
    const limit = safePeopleRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many registry submissions. Please wait ${limit.retryAfterSeconds}s.`
      });
      return;
    }

    try {
      const { name, phone, location, notes } = req.body || {};
      if (!name || !phone) {
        res.status(400).json({ error: 'Name and phone number are required.' });
        return;
      }
      const record = await addSafePersonRecord({ name, phone, location, notes });
      res.status(201).json({ person: record });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to save safe registry entry.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/notifications/:id/read', async (req, res) => {
    const ip = getClientIp(req);
    const limit = notificationRateLimiter.check(ip);
    if (!limit.allowed) {
      res.status(429).json({ error: 'Too many notification requests.' });
      return;
    }

    await markNotificationReadRecord(req.params.id);
    res.json({ ok: true });
  });

  // Safe final error handler — never expose internal stack traces or details
  app.use(
    (
      _err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (res.headersSent) return;
      res.status(500).json({ error: 'Internal server error.' });
    }
  );

  return app;
}

async function startServer() {
  const app = await createResqApp();

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`RESQ Bangladesh full-stack server running on http://0.0.0.0:${PORT}`);
  });
}

// fileURLToPath (not URL.pathname) so this also works on Windows:
// pathname gives "/F:/project/server.ts" which never matches argv[1].
const isEntrypoint =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  startServer().catch((err) => {
    console.error('Failed to start RESQ Bangladesh server:', err);
    process.exit(1);
  });
}
