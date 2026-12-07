import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AuditLogEntry,
  CycloneShelter,
  DisasterAlert,
  EmergencyCategory,
  Hospital,
  IncidentMedia,
  IncidentReport,
  IncidentStatus,
  LocationCoordinates,
  NotificationDeliveryLog,
  RescueTeam,
  ServiceBranch,
  StructuredAddress,
  SystemAuditLog,
  UserRole
} from '../src/types/index.ts';
import {
  BANGLADESH_DISTRICTS,
  INITIAL_ALERTS,
  INITIAL_HOSPITALS,
  INITIAL_INCIDENTS,
  INITIAL_RESCUE_TEAMS,
  INITIAL_SHELTERS
} from '../src/data/bangladeshData.ts';
import { generateAiAssessment } from '../src/utils/aiEngine.ts';
import { findPotentialDuplicates, calculateHaversineDistance } from '../src/utils/geo.ts';
import { canTransitionStatus } from '../src/utils/dispatch.ts';
import { isValidCoordinatePair, resolveLocationStatus } from '../src/utils/geolocation.ts';
import {
  generateTrackingCode,
  maskPhoneNumber,
  sanitizePlainText,
  sanitizeSafePhone
} from '../src/utils/security.ts';
import {
  hashPassword,
  isEnvAdminPasscodeConfigured,
  revokeUserSessions,
  validatePasswordStrength,
  verifyPassword,
  type AuthSessionUser
} from './auth.ts';
import { loadStateFromMysql, syncStateToMysql } from './db.ts';

export interface SafePersonRecord {
  id: string;
  name: string;
  phone: string;
  location: string;
  notes: string;
  timestamp: string;
}

export interface NotificationRecord {
  id: string;
  title: string;
  message: string;
  timestamp: string;
  read: boolean;
  type: 'urgent' | 'info' | 'dispatch';
  incidentId?: string;
}

export interface StaffAccountRecord {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  passwordHash: string;
  accountStatus: 'ACTIVE' | 'SUSPENDED';
  createdAt: string;
  lastLoginAt?: string;
}

export interface PublicAccountRecord {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  accountStatus: 'ACTIVE' | 'SUSPENDED';
  createdAt: string;
  lastLoginAt?: string;
}

export interface DatabaseState {
  incidents: IncidentReport[];
  rescueTeams: RescueTeam[];
  shelters: CycloneShelter[];
  hospitals: Hospital[];
  alerts: DisasterAlert[];
  safePeople: SafePersonRecord[];
  notifications: NotificationRecord[];
  deliveryLogs: NotificationDeliveryLog[];
  users: StaffAccountRecord[];
  systemAuditLogs: SystemAuditLog[];
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'resq_db.json');
const DEFAULT_DUPLICATE_RADIUS_KM = 1.5;

const PRIVILEGED_DETAIL_ROLES: UserRole[] = [
  'operator',
  'rescue_team',
  'district_admin',
  'super_admin',
  'medical_responder',
  'fire_responder',
  'police_responder'
];

const PUBLIC_MASKED_ROLES: UserRole[] = ['citizen', 'volunteer', 'relief_org'];

const INITIAL_SAFE_PEOPLE: SafePersonRecord[] = [
  {
    id: 'SAFE-1',
    name: 'Farhana Yasmin',
    phone: '01712345678',
    location: "Teknaf High School Shelter, Cox's Bazar",
    notes: 'Reached shelter safely with 2 kids and elder mother.',
    timestamp: '2026-11-05T16:00:00Z'
  },
  {
    id: 'SAFE-2',
    name: 'Mahbubur Rahman',
    phone: '01898765432',
    location: 'Tahirpur Upazila Parishad, Sunamganj',
    notes: 'Safe on high ground, livestock secured.',
    timestamp: '2026-11-05T17:30:00Z'
  }
];

const INITIAL_NOTIFICATIONS: NotificationRecord[] = [
  {
    id: 'NOTIF-1',
    title: 'Special Cyclone Warning (Signal 4 - Demo)',
    message: "Coastal evacuation guidance active for Cox's Bazar and Chattogram polders.",
    timestamp: '10m ago',
    read: false,
    type: 'urgent'
  },
  {
    id: 'NOTIF-2',
    title: 'Rescue Mission Dispatched (Demo)',
    message: 'Swiftwater Rescue Unit deployed to Tahirpur flash flood zone.',
    timestamp: '25m ago',
    read: false,
    type: 'dispatch'
  }
];

let cachedState: DatabaseState | null = null;
let txChain: Promise<unknown> = Promise.resolve();

const VALID_EMERGENCY_CATEGORIES: EmergencyCategory[] = [
  'Flood',
  'Cyclone',
  'Fire',
  'Earthquake',
  'Landslide',
  'Building Collapse',
  'Road Accident',
  'Medical Emergency',
  'Drowning',
  'Missing Person',
  'Other Emergency'
];

const PRIVILEGED_STAFF_ROLES: UserRole[] = [
  'operator',
  'rescue_team',
  'volunteer',
  'medical_responder',
  'hospital_staff',
  'police_responder',
  'fire_responder',
  'disaster_analyst',
  'relief_org',
  'district_admin',
  'super_admin'
];

function createInitialState(): DatabaseState {
  return {
    incidents: structuredClone(INITIAL_INCIDENTS),
    rescueTeams: structuredClone(INITIAL_RESCUE_TEAMS),
    shelters: structuredClone(INITIAL_SHELTERS),
    hospitals: structuredClone(INITIAL_HOSPITALS),
    alerts: structuredClone(INITIAL_ALERTS),
    safePeople: structuredClone(INITIAL_SAFE_PEOPLE),
    notifications: structuredClone(INITIAL_NOTIFICATIONS),
    deliveryLogs: [],
    users: [],
    systemAuditLogs: []
  };
}

function sanitizeParsedJson<T>(rawText: string): T {
  return JSON.parse(rawText, (key, value) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return undefined;
    }
    return value;
  }) as T;
}

function normalizeLoadedIncidents(incidents: IncidentReport[]): IncidentReport[] {
  return incidents.map((inc) => {
    const isDemo = Boolean(inc.isDemo);
    const loc = inc.location || {
      lat: null,
      lng: null,
      division: 'Bangladesh',
      district: 'Unspecified Area',
      upazila: 'Unspecified',
      locationSource: 'unlocated' as const
    };
    return {
      ...inc,
      isDemo,
      dataSource: inc.dataSource || (isDemo ? 'demo' : 'real'),
      location: {
        ...loc,
        locationStatus:
          loc.locationStatus ||
          resolveLocationStatus(loc.lat, loc.lng, loc.locationSource, loc.landmark)
      }
    };
  });
}

async function ensureLoaded(): Promise<DatabaseState> {
  if (cachedState) return cachedState;

  // XAMPP MySQL is the primary store when DB_ENABLED=true (see server/db.ts).
  // Falls back to data/resq_db.json automatically when MySQL is unavailable.
  try {
    const mysqlState = await loadStateFromMysql();
    if (mysqlState) {
      cachedState = {
        ...mysqlState,
        incidents: normalizeLoadedIncidents(mysqlState.incidents)
      };
      return cachedState;
    }
  } catch {
    // loadStateFromMysql already logs and falls back; keep JSON path below.
  }

  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  try {
    const raw = await fs.readFile(DB_FILE, 'utf-8');
    const parsed = sanitizeParsedJson<Partial<DatabaseState>>(raw);
    const defaults = createInitialState();
    const normalizedIncidents: IncidentReport[] = Array.isArray(parsed.incidents)
      ? parsed.incidents.map((inc) => {
          const isDemo = Boolean(inc.isDemo);
          const loc = inc.location || {
            lat: null,
            lng: null,
            division: 'Bangladesh',
            district: 'Unspecified Area',
            upazila: 'Unspecified',
            locationSource: 'unlocated' as const
          };
          return {
            ...inc,
            isDemo,
            dataSource: inc.dataSource || (isDemo ? 'demo' : 'real'),
            location: {
              ...loc,
              locationStatus:
                loc.locationStatus ||
                resolveLocationStatus(loc.lat, loc.lng, loc.locationSource, loc.landmark)
            }
          };
        })
      : defaults.incidents;

    cachedState = {
      incidents: normalizedIncidents,
      rescueTeams: Array.isArray(parsed.rescueTeams) ? parsed.rescueTeams : defaults.rescueTeams,
      shelters: Array.isArray(parsed.shelters) ? parsed.shelters : defaults.shelters,
      hospitals: Array.isArray(parsed.hospitals) ? parsed.hospitals : defaults.hospitals,
      alerts: Array.isArray(parsed.alerts) ? parsed.alerts : defaults.alerts,
      safePeople: Array.isArray(parsed.safePeople) ? parsed.safePeople : defaults.safePeople,
      notifications: Array.isArray(parsed.notifications)
        ? parsed.notifications
        : defaults.notifications,
      deliveryLogs: Array.isArray(parsed.deliveryLogs) ? parsed.deliveryLogs : [],
      users: Array.isArray(parsed.users) ? parsed.users : [],
      systemAuditLogs: Array.isArray(parsed.systemAuditLogs) ? parsed.systemAuditLogs : []
    };
  } catch {
    cachedState = createInitialState();
    await persistState(cachedState);
  }
  return cachedState;
}

async function persistState(state: DatabaseState): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  const tempFile = `${DB_FILE}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(state, null, 2), { encoding: 'utf-8', mode: 0o600 });
  await fs.rename(tempFile, DB_FILE);
  try {
    await fs.chmod(DB_FILE, 0o600);
  } catch {
    // Ignore on filesystems that do not support chmod
  }
  // Mirror to XAMPP MySQL (resq_bangladesh) when DB_ENABLED=true.
  // Never throws: JSON remains the fallback if MySQL is down.
  await syncStateToMysql(state).catch(() => {});
}

export async function withTransaction<T>(fn: (state: DatabaseState) => Promise<T> | T): Promise<T> {
  const run = txChain.then(async () => {
    const state = await ensureLoaded();
    const result = await fn(state);
    await persistState(state);
    return result;
  });
  txChain = run.catch(() => {});
  return run;
}

export async function readState(): Promise<DatabaseState> {
  return ensureLoaded();
}

export function sanitizeIncidentForRole(
  inc: IncidentReport,
  role: UserRole,
  includeTrackingCode = false
): IncidentReport {
  const shouldMaskPhones = PUBLIC_MASKED_ROLES.includes(role);
  const copy: IncidentReport = {
    ...inc,
    reporterPhone: shouldMaskPhones ? maskPhoneNumber(inc.reporterPhone) : inc.reporterPhone,
    emergencyContactPhone: shouldMaskPhones
      ? maskPhoneNumber(inc.emergencyContactPhone)
      : inc.emergencyContactPhone
  };
  if (!includeTrackingCode) {
    delete copy.trackingCode;
  }
  return copy;
}

export function sanitizeSafePersonForRole(
  person: SafePersonRecord,
  role: UserRole
): SafePersonRecord {
  const shouldMask = PUBLIC_MASKED_ROLES.includes(role);
  return {
    ...person,
    phone: shouldMask ? maskPhoneNumber(person.phone) : person.phone
  };
}

function inferDistrictAndDivision(
  lat: number | null,
  lng: number | null,
  fallbackDistrict?: string,
  landmark?: string
) {
  if (typeof lat === 'number' && typeof lng === 'number' && isValidCoordinatePair(lat, lng)) {
    let best = BANGLADESH_DISTRICTS[0];
    let bestDist = Infinity;
    for (const d of BANGLADESH_DISTRICTS) {
      const dist = calculateHaversineDistance(lat, lng, d.lat, d.lng);
      if (dist < bestDist) {
        bestDist = dist;
        best = d;
      }
    }
    if (bestDist <= 120) {
      return {
        division: best.division,
        district: best.name,
        upazila: best.upazilas[0] || 'Sadar'
      };
    }
  }
  const searchPool = `${fallbackDistrict || ''} ${landmark || ''}`.toLowerCase();
  const matched = BANGLADESH_DISTRICTS.find(
    (d) =>
      d.name.toLowerCase() === (fallbackDistrict || '').toLowerCase() ||
      searchPool.includes(d.name.toLowerCase()) ||
      (d.nameBn && searchPool.includes(d.nameBn))
  );
  if (matched) {
    return {
      division: matched.division,
      district: matched.name,
      upazila: matched.upazilas[0] || 'Sadar'
    };
  }
  return {
    division: 'Bangladesh',
    district: fallbackDistrict ? sanitizePlainText(fallbackDistrict, 60) : 'Unspecified Area',
    upazila: 'Unspecified'
  };
}

function createDeliveryLogs(
  incidentId: string,
  summaryMessage: string,
  hasPhone: boolean
): NotificationDeliveryLog[] {
  const now = new Date().toISOString();
  const smsConfigured = Boolean(process.env.RESQ_SMS_GATEWAY_URL);
  const emailConfigured = Boolean(process.env.RESQ_SMTP_URL);

  return [
    {
      id: `DLV-${crypto.randomUUID().slice(0, 8)}`,
      incidentId,
      channel: 'in_app',
      status: 'delivered',
      recipientSummary: 'Citizen & Tracking Session',
      message: summaryMessage,
      timestamp: now,
      providerNote: 'Delivered to RESQ in-app notification bus'
    },
    {
      id: `DLV-${crypto.randomUUID().slice(0, 8)}`,
      incidentId,
      channel: 'dashboard_alert',
      status: 'delivered',
      recipientSummary: 'Operators & Authorized Responders',
      message: summaryMessage,
      timestamp: now,
      providerNote: 'Logged on Operations Command Queue'
    },
    {
      id: `DLV-${crypto.randomUUID().slice(0, 8)}`,
      incidentId,
      channel: 'sms',
      status: smsConfigured && hasPhone ? 'delivered' : 'not_configured',
      recipientSummary: hasPhone ? 'Citizen / Emergency Contact SMS' : 'No phone provided',
      message: summaryMessage,
      timestamp: now,
      providerNote: smsConfigured
        ? 'Dispatched via configured SMS gateway'
        : 'SMS gateway not configured (RESQ_SMS_GATEWAY_URL unset); delivery not sent'
    },
    {
      id: `DLV-${crypto.randomUUID().slice(0, 8)}`,
      incidentId,
      channel: 'email',
      status: emailConfigured ? 'delivered' : 'not_configured',
      recipientSummary: 'District Command Duty Email',
      message: summaryMessage,
      timestamp: now,
      providerNote: emailConfigured
        ? 'Dispatched via SMTP relay'
        : 'Email relay not configured (RESQ_SMTP_URL unset); delivery not sent'
    }
  ];
}

export interface CreateEmergencyInput {
  category?: EmergencyCategory;
  lat?: number | null;
  lng?: number | null;
  accuracyMeters?: number;
  locationSource?: LocationCoordinates['locationSource'];
  locationTimestamp?: string;
  formattedAddress?: string;
  structuredAddress?: StructuredAddress;
  landmark?: string;
  nearbyLandmarkName?: string;
  nearbyLandmarkCategory?: string;
  nearbyLandmarkDistanceMeters?: number;
  district?: string;
  upazila?: string;
  division?: string;
  description?: string;
  affectedPeople?: number;
  hasInjured?: boolean;
  hasTrapped?: boolean;
  specialNeeds?: string;
  reporterName?: string;
  reporterPhone?: string;
  emergencyContactPhone?: string;
  isAnonymous?: boolean;
  isLiveTracking?: boolean;
}

function sanitizeStructuredAddress(raw: unknown): StructuredAddress | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const fields: (keyof StructuredAddress)[] = [
    'houseNumber',
    'road',
    'neighborhood',
    'locality',
    'upazila',
    'district',
    'division',
    'postalCode',
    'country'
  ];
  const out: StructuredAddress = {};
  let hasAny = false;
  for (const key of fields) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      out[key] = sanitizePlainText(obj[key], 100);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

const VALID_LOCATION_SOURCES: LocationCoordinates['locationSource'][] = [
  'gps',
  'map_manual',
  'address_manual',
  'landmark',
  'shared_location',
  'unlocated'
];

function sanitizeLocationSource(
  raw: unknown,
  fallback: LocationCoordinates['locationSource']
): LocationCoordinates['locationSource'] {
  return typeof raw === 'string' && VALID_LOCATION_SOURCES.includes(raw as LocationCoordinates['locationSource'])
    ? (raw as LocationCoordinates['locationSource'])
    : fallback;
}

function formatLandmarkTitle(category: EmergencyCategory, place: string): string {
  return /^near\b/i.test(place) ? `${category} SOS ${place}` : `${category} SOS near ${place}`;
}

export async function createEmergencyRecord(input: CreateEmergencyInput): Promise<{
  incident: IncidentReport;
  trackingCode: string;
  deliveryLogs: NotificationDeliveryLog[];
}> {
  return withTransaction((state) => {
    const now = new Date().toISOString();
    const id = `RESQ-2026-${crypto.randomInt(1000, 9999)}`;
    const trackingCode = generateTrackingCode(6);

    const category: EmergencyCategory =
      input.category && VALID_EMERGENCY_CATEGORIES.includes(input.category)
        ? input.category
        : 'Other Emergency';
    const hasCoords = isValidCoordinatePair(input.lat, input.lng);
    const lat = hasCoords ? Number((input.lat as number).toFixed(6)) : null;
    const lng = hasCoords ? Number((input.lng as number).toFixed(6)) : null;

    const structuredAddress = sanitizeStructuredAddress(input.structuredAddress);
    const inferred = inferDistrictAndDivision(
      lat,
      lng,
      input.district || structuredAddress?.district,
      input.landmark
    );
    const division =
      sanitizePlainText(input.division, 60) || structuredAddress?.division || inferred.division;
    const district =
      sanitizePlainText(input.district, 60) || structuredAddress?.district || inferred.district;
    const upazila =
      sanitizePlainText(input.upazila, 60) || structuredAddress?.upazila || inferred.upazila;
    const landmark = sanitizePlainText(input.landmark, 160);
    const formattedAddress = sanitizePlainText(input.formattedAddress, 240);
    const nearbyLandmarkName = sanitizePlainText(input.nearbyLandmarkName, 140);
    const nearbyLandmarkCategory = sanitizePlainText(input.nearbyLandmarkCategory, 60);
    const nearbyLandmarkDistanceMeters =
      typeof input.nearbyLandmarkDistanceMeters === 'number' &&
      Number.isFinite(input.nearbyLandmarkDistanceMeters) &&
      input.nearbyLandmarkDistanceMeters >= 0
        ? Math.round(input.nearbyLandmarkDistanceMeters)
        : undefined;

    let locationSource = sanitizeLocationSource(input.locationSource, 'unlocated');
    if (!hasCoords) {
      locationSource = landmark ? 'landmark' : 'unlocated';
    } else if (locationSource === 'unlocated') {
      locationSource = 'map_manual';
    }
    const locationStatus = resolveLocationStatus(lat, lng, locationSource, landmark);
    const gpsAccuracy =
      locationSource === 'gps' &&
      typeof input.accuracyMeters === 'number' &&
      Number.isFinite(input.accuracyMeters)
        ? Math.round(input.accuracyMeters)
        : undefined;

    const description =
      sanitizePlainText(input.description, 800) ||
      `Urgent ${category} SOS request submitted via One-Tap Emergency Button.`;

    const affectedPeople =
      typeof input.affectedPeople === 'number' && Number.isFinite(input.affectedPeople)
        ? Math.max(1, Math.min(5000, Math.round(input.affectedPeople)))
        : 1;

    const hasInjured = Boolean(input.hasInjured);
    const hasTrapped = Boolean(input.hasTrapped);
    const specialNeeds = sanitizePlainText(input.specialNeeds, 240);

    const aiAssessment = generateAiAssessment({
      title: `${category} SOS at ${landmark || upazila}, ${district}`,
      description,
      affectedPeople,
      hasInjured,
      hasTrapped
    });

    const duplicates = findPotentialDuplicates(
      lat,
      lng,
      category,
      state.incidents,
      DEFAULT_DUPLICATE_RADIUS_KM
    );
    if (duplicates.length > 0) {
      aiAssessment.isLikelyDuplicate = true;
      aiAssessment.duplicateOfId = duplicates[0].id;
    }

    const isAnonymous = input.isAnonymous !== undefined ? Boolean(input.isAnonymous) : !input.reporterName;
    const reporterPhone = sanitizePlainText(input.reporterPhone, 30);
    const emergencyContactPhone = sanitizePlainText(input.emergencyContactPhone, 30);

    const auditEntry: AuditLogEntry = {
      id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      action: 'EMERGENCY_CREATED',
      actor: isAnonymous ? 'Guest Citizen' : sanitizePlainText(input.reporterName, 80) || 'Guest Citizen',
      role: 'citizen',
      newStatus: 'PENDING',
      details: `One-Tap SOS created (${locationStatus}${
        typeof gpsAccuracy === 'number' ? `, ±${gpsAccuracy}m` : ''
      })`
    };

    const incident: IncidentReport = {
      id,
      trackingCode,
      timestamp: now,
      lastUpdatedAt: now,
      category,
      title: landmark
        ? formatLandmarkTitle(category, landmark)
        : nearbyLandmarkName
          ? formatLandmarkTitle(category, nearbyLandmarkName)
          : hasCoords
            ? `${category} SOS in ${upazila}, ${district}`
            : `${category} SOS (Location Pending)`,
      description,
      location: {
        lat,
        lng,
        division,
        district,
        upazila,
        addressDetails: landmark || formattedAddress || undefined,
        formattedAddress: formattedAddress || undefined,
        structuredAddress,
        landmark: landmark || undefined,
        nearbyLandmarkName: nearbyLandmarkName || undefined,
        nearbyLandmarkCategory: nearbyLandmarkCategory || undefined,
        nearbyLandmarkDistanceMeters,
        accuracyMeters: gpsAccuracy,
        locationSource,
        locationStatus,
        locationTimestamp: input.locationTimestamp || (hasCoords ? now : undefined)
      },
      status: 'PENDING',
      missionStage: 'UNASSIGNED',
      severity: aiAssessment.severityLevel,
      affectedPeople,
      hasInjured,
      hasTrapped,
      specialNeeds: specialNeeds || undefined,
      reporterName: isAnonymous
        ? 'Anonymous Citizen'
        : sanitizePlainText(input.reporterName, 80) || 'Citizen',
      reporterPhone: reporterPhone || 'Not provided',
      emergencyContactPhone: emergencyContactPhone || undefined,
      isAnonymous,
      isGuest: true,
      isDemo: false,
      dataSource: 'real',
      isLiveTracking: Boolean(input.isLiveTracking && hasCoords && locationSource === 'gps'),
      lastLocationUpdate: hasCoords ? now : undefined,
      aiAssessment,
      media: [],
      updates: [
        {
          timestamp: now,
          message: `One-Tap SOS received (${locationSource}). Awaiting operator verification.`,
          updatedBy: 'RESQ SOS Gateway'
        }
      ],
      auditLogs: [auditEntry]
    };

    state.incidents.unshift(incident);

    const notifMessage = `${incident.category} SOS (${incident.id}) at ${
      landmark || `${upazila}, ${district}`
    }`;

    state.notifications.unshift({
      id: `NOTIF-${crypto.randomUUID().slice(0, 8)}`,
      title: 'New Emergency SOS Received',
      message: notifMessage,
      timestamp: 'Just now',
      read: false,
      type: 'urgent',
      incidentId: incident.id
    });

    const deliveryLogs = createDeliveryLogs(incident.id, notifMessage, Boolean(reporterPhone));
    state.deliveryLogs.unshift(...deliveryLogs);
    state.deliveryLogs = state.deliveryLogs.slice(0, 100);

    return { incident, trackingCode, deliveryLogs };
  });
}

export async function updateEmergencyDetails(
  incidentId: string,
  auth: { trackingCode?: string; role?: UserRole },
  patch: {
    category?: EmergencyCategory;
    description?: string;
    affectedPeople?: number;
    hasInjured?: boolean;
    hasTrapped?: boolean;
    specialNeeds?: string;
    reporterPhone?: string;
    emergencyContactPhone?: string;
    landmark?: string;
    nearbyLandmarkName?: string;
    nearbyLandmarkCategory?: string;
    nearbyLandmarkDistanceMeters?: number;
    lat?: number | null;
    lng?: number | null;
    accuracyMeters?: number;
    locationSource?: LocationCoordinates['locationSource'];
    formattedAddress?: string;
    structuredAddress?: StructuredAddress;
    mediaAttachment?: IncidentMedia;
  }
): Promise<IncidentReport> {
  return withTransaction((state) => {
    const inc = state.incidents.find((i) => i.id === incidentId);
    if (!inc) throw new Error('NOT_FOUND');

    const isPrivileged = Boolean(auth.role && PRIVILEGED_DETAIL_ROLES.includes(auth.role));
    const validCode = Boolean(
      auth.trackingCode && inc.trackingCode && auth.trackingCode.toUpperCase() === inc.trackingCode
    );
    if (!isPrivileged && !validCode) {
      throw new Error('FORBIDDEN');
    }

    const now = new Date().toISOString();
    if (patch.category) inc.category = patch.category;
    if (typeof patch.description === 'string' && patch.description.trim()) {
      inc.description = sanitizePlainText(patch.description, 800);
    }
    if (typeof patch.affectedPeople === 'number' && Number.isFinite(patch.affectedPeople)) {
      inc.affectedPeople = Math.max(1, Math.min(5000, Math.round(patch.affectedPeople)));
    }
    if (typeof patch.hasInjured === 'boolean') inc.hasInjured = patch.hasInjured;
    if (typeof patch.hasTrapped === 'boolean') inc.hasTrapped = patch.hasTrapped;
    if (typeof patch.specialNeeds === 'string') {
      inc.specialNeeds = sanitizePlainText(patch.specialNeeds, 240);
    }
    if (typeof patch.reporterPhone === 'string' && patch.reporterPhone.trim()) {
      inc.reporterPhone = sanitizePlainText(patch.reporterPhone, 30);
    }
    if (typeof patch.emergencyContactPhone === 'string' && patch.emergencyContactPhone.trim()) {
      inc.emergencyContactPhone = sanitizePlainText(patch.emergencyContactPhone, 30);
    }
    if (typeof patch.landmark === 'string' && patch.landmark.trim()) {
      const lm = sanitizePlainText(patch.landmark, 160);
      inc.location.landmark = lm;
      inc.location.addressDetails = lm;
      if (!isValidCoordinatePair(inc.location.lat, inc.location.lng)) {
        inc.location.locationSource = 'landmark';
        inc.location.locationStatus = 'LANDMARK_ONLY';
      }
      inc.title = formatLandmarkTitle(inc.category, lm);
    }
    if (typeof patch.nearbyLandmarkName === 'string' && patch.nearbyLandmarkName.trim()) {
      inc.location.nearbyLandmarkName = sanitizePlainText(patch.nearbyLandmarkName, 140);
      if (typeof patch.nearbyLandmarkCategory === 'string') {
        inc.location.nearbyLandmarkCategory = sanitizePlainText(patch.nearbyLandmarkCategory, 60);
      }
      if (
        typeof patch.nearbyLandmarkDistanceMeters === 'number' &&
        Number.isFinite(patch.nearbyLandmarkDistanceMeters)
      ) {
        inc.location.nearbyLandmarkDistanceMeters = Math.round(patch.nearbyLandmarkDistanceMeters);
      }
    }
    const sanitizedPatchStruct = sanitizeStructuredAddress(patch.structuredAddress);
    if (sanitizedPatchStruct) {
      inc.location.structuredAddress = sanitizedPatchStruct;
    }
    if (isValidCoordinatePair(patch.lat, patch.lng)) {
      const requestedSource = sanitizeLocationSource(patch.locationSource, 'map_manual');
      const nextSource = requestedSource === 'unlocated' ? 'map_manual' : requestedSource;
      inc.location.lat = Number((patch.lat as number).toFixed(6));
      inc.location.lng = Number((patch.lng as number).toFixed(6));
      inc.location.locationSource = nextSource;
      inc.location.locationStatus = resolveLocationStatus(
        inc.location.lat,
        inc.location.lng,
        nextSource,
        inc.location.landmark
      );
      inc.location.locationTimestamp = now;
      if (nextSource === 'gps' && typeof patch.accuracyMeters === 'number' && Number.isFinite(patch.accuracyMeters)) {
        inc.location.accuracyMeters = Math.round(patch.accuracyMeters);
      } else if (nextSource !== 'gps') {
        inc.location.accuracyMeters = undefined;
      }
      if (patch.formattedAddress) {
        inc.location.formattedAddress = sanitizePlainText(patch.formattedAddress, 240);
      }
      const inferred = inferDistrictAndDivision(
        inc.location.lat,
        inc.location.lng,
        sanitizedPatchStruct?.district
      );
      inc.location.division = sanitizedPatchStruct?.division || inferred.division;
      inc.location.district = sanitizedPatchStruct?.district || inferred.district;
      inc.location.upazila = sanitizedPatchStruct?.upazila || inferred.upazila;
      if (!inc.location.landmark) {
        inc.title = `${inc.category} SOS in ${inc.location.upazila}, ${inc.location.district}`;
      }
      inc.lastLocationUpdate = now;
    }
    if (patch.mediaAttachment) {
      inc.media.push(patch.mediaAttachment);
    }

    inc.aiAssessment = generateAiAssessment({
      title: inc.title,
      description: inc.description,
      affectedPeople: inc.affectedPeople,
      hasInjured: inc.hasInjured,
      hasTrapped: inc.hasTrapped
    });
    inc.severity = inc.aiAssessment.severityLevel;
    inc.lastUpdatedAt = now;

    inc.updates.push({
      timestamp: now,
      message: patch.mediaAttachment
        ? `Attached ${patch.mediaAttachment.type} evidence.`
        : 'Additional emergency details updated.',
      updatedBy: isPrivileged ? `Responder (${auth.role})` : 'Victim / Guest Reporter'
    });

    inc.auditLogs = inc.auditLogs || [];
    inc.auditLogs.push({
      id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      action: 'DETAILS_UPDATED',
      actor: isPrivileged ? `Staff (${auth.role})` : 'Guest Reporter',
      role: auth.role || 'citizen',
      newStatus: inc.status,
      details: patch.mediaAttachment
        ? `Attached ${patch.mediaAttachment.type} media`
        : 'Updated emergency details'
    });

    return inc;
  });
}

export async function updateEmergencyLiveLocation(
  incidentId: string,
  auth: { trackingCode?: string; role?: UserRole },
  loc: {
    lat?: number | null;
    lng?: number | null;
    accuracyMeters?: number;
    locationSource?: LocationCoordinates['locationSource'];
    formattedAddress?: string;
    structuredAddress?: StructuredAddress;
    nearbyLandmarkName?: string;
    nearbyLandmarkCategory?: string;
    nearbyLandmarkDistanceMeters?: number;
    isLiveTracking: boolean;
  }
): Promise<IncidentReport> {
  return withTransaction((state) => {
    const inc = state.incidents.find((i) => i.id === incidentId);
    if (!inc) throw new Error('NOT_FOUND');

    const isPrivileged = Boolean(auth.role && PRIVILEGED_DETAIL_ROLES.includes(auth.role));
    const validCode = Boolean(
      auth.trackingCode && inc.trackingCode && auth.trackingCode.toUpperCase() === inc.trackingCode
    );
    if (!isPrivileged && !validCode) {
      throw new Error('FORBIDDEN');
    }

    const now = new Date().toISOString();
    inc.isLiveTracking = Boolean(loc.isLiveTracking);

    const sanitizedStruct = sanitizeStructuredAddress(loc.structuredAddress);
    if (sanitizedStruct) {
      inc.location.structuredAddress = sanitizedStruct;
    }
    if (typeof loc.nearbyLandmarkName === 'string' && loc.nearbyLandmarkName.trim()) {
      inc.location.nearbyLandmarkName = sanitizePlainText(loc.nearbyLandmarkName, 140);
      if (typeof loc.nearbyLandmarkCategory === 'string') {
        inc.location.nearbyLandmarkCategory = sanitizePlainText(loc.nearbyLandmarkCategory, 60);
      }
      if (
        typeof loc.nearbyLandmarkDistanceMeters === 'number' &&
        Number.isFinite(loc.nearbyLandmarkDistanceMeters)
      ) {
        inc.location.nearbyLandmarkDistanceMeters = Math.round(loc.nearbyLandmarkDistanceMeters);
      }
    }

    if (isValidCoordinatePair(loc.lat, loc.lng)) {
      const requestedSource = sanitizeLocationSource(loc.locationSource, 'gps');
      const nextSource = requestedSource === 'unlocated' ? 'gps' : requestedSource;

      const isUserExplicitLocation =
        inc.location.locationSource === 'map_manual' ||
        inc.location.locationSource === 'address_manual' ||
        inc.location.locationSource === 'shared_location';
      if (isUserExplicitLocation && nextSource === 'gps' && !loc.isLiveTracking) {
        inc.lastUpdatedAt = now;
        return inc;
      }

      const wasUnlocated = !isValidCoordinatePair(inc.location.lat, inc.location.lng);
      inc.location.lat = Number((loc.lat as number).toFixed(6));
      inc.location.lng = Number((loc.lng as number).toFixed(6));
      inc.location.locationSource = nextSource;
      inc.location.locationStatus = resolveLocationStatus(
        inc.location.lat,
        inc.location.lng,
        nextSource,
        inc.location.landmark
      );
      inc.location.locationTimestamp = now;
      if (
        nextSource === 'gps' &&
        typeof loc.accuracyMeters === 'number' &&
        Number.isFinite(loc.accuracyMeters)
      ) {
        inc.location.accuracyMeters = Math.round(loc.accuracyMeters);
      } else if (nextSource !== 'gps') {
        inc.location.accuracyMeters = undefined;
      }
      if (loc.formattedAddress) {
        inc.location.formattedAddress = sanitizePlainText(loc.formattedAddress, 240);
      }
      const inferred = inferDistrictAndDivision(
        inc.location.lat,
        inc.location.lng,
        sanitizedStruct?.district
      );
      inc.location.division = sanitizedStruct?.division || inferred.division;
      inc.location.district = sanitizedStruct?.district || inferred.district;
      inc.location.upazila = sanitizedStruct?.upazila || inferred.upazila;
      if (!inc.location.landmark) {
        inc.title = `${inc.category} SOS in ${inc.location.upazila}, ${inc.location.district}`;
      }
      inc.lastLocationUpdate = now;

      if (wasUnlocated) {
        inc.updates.push({
          timestamp: now,
          message: `Location acquired (${nextSource}: ${inc.location.lat.toFixed(5)}, ${inc.location.lng.toFixed(5)}${
            typeof inc.location.accuracyMeters === 'number' ? `, ±${inc.location.accuracyMeters}m` : ''
          }).`,
          updatedBy: 'RESQ Location Service'
        });
      }
    }
    inc.lastUpdatedAt = now;
    return inc;
  });
}

export async function verifyIncidentRecord(
  incidentId: string,
  operatorName: string,
  role: UserRole
): Promise<IncidentReport> {
  return withTransaction((state) => {
    const inc = state.incidents.find((i) => i.id === incidentId);
    if (!inc) throw new Error('NOT_FOUND');

    const check = canTransitionStatus(inc.status, 'VERIFIED', role);
    if (!check.allowed) throw new Error(check.reason || 'FORBIDDEN');

    const now = new Date().toISOString();
    const prev = inc.status;
    inc.status = 'VERIFIED';
    inc.verifiedBy = sanitizePlainText(operatorName, 80) || 'Duty Officer';
    inc.verifiedAt = now;
    inc.lastUpdatedAt = now;
    inc.updates.push({
      timestamp: now,
      message: `Incident verified by ${inc.verifiedBy}. Ready for responder dispatch.`,
      updatedBy: inc.verifiedBy
    });
    inc.auditLogs = inc.auditLogs || [];
    inc.auditLogs.push({
      id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      action: 'INCIDENT_VERIFIED',
      actor: inc.verifiedBy,
      role,
      previousStatus: prev,
      newStatus: 'VERIFIED',
      details: 'Operator verified coordinates and emergency credibility'
    });
    return inc;
  });
}

function inferServiceBranchForTeam(team: RescueTeam): ServiceBranch {
  if (team.type === 'Fire Service') return 'fire';
  if (team.type === 'Red Crescent' || team.id.includes('MED')) return 'medical';
  if (team.id.includes('POL')) return 'police';
  if (team.type === 'Volunteer Unit') return 'volunteer';
  return 'rescue';
}

export async function assignIncidentTeam(
  incidentId: string,
  teamId: string,
  role: UserRole,
  actorName = 'Operations Dispatcher'
): Promise<{ incident: IncidentReport; team: RescueTeam }> {
  return withTransaction((state) => {
    const inc = state.incidents.find((i) => i.id === incidentId);
    if (!inc) throw new Error('NOT_FOUND');
    const team = state.rescueTeams.find((t) => t.id === teamId);
    if (!team) throw new Error('TEAM_NOT_FOUND');

    const check = canTransitionStatus(inc.status, 'ASSIGNED', role);
    if (!check.allowed) throw new Error(check.reason || 'FORBIDDEN');
    if (!team.available) throw new Error('TEAM_UNAVAILABLE');

    const now = new Date().toISOString();
    const prev = inc.status;
    inc.status = 'ASSIGNED';
    inc.missionStage = 'ASSIGNED';
    inc.assignedTeamId = team.id;
    inc.assignedServiceBranch = inferServiceBranchForTeam(team);
    inc.lastUpdatedAt = now;
    const actorClean = sanitizePlainText(actorName, 80);
    inc.updates.push({
      timestamp: now,
      message: `Assigned to unit: ${team.name}. Awaiting unit acceptance.`,
      updatedBy: actorClean
    });
    inc.auditLogs = inc.auditLogs || [];
    inc.auditLogs.push({
      id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      action: 'TEAM_ASSIGNED',
      actor: actorClean,
      role,
      previousStatus: prev,
      newStatus: 'ASSIGNED',
      details: `Assigned ${team.name} (${team.id})`
    });

    team.available = false;
    team.activeMissionId = `MISSION-${inc.id}`;

    const msg = `${team.name} assigned to ${inc.id} (${inc.category})`;
    state.notifications.unshift({
      id: `NOTIF-${crypto.randomUUID().slice(0, 8)}`,
      title: 'Responder Unit Assigned',
      message: msg,
      timestamp: 'Just now',
      read: false,
      type: 'dispatch',
      incidentId: inc.id
    });
    state.deliveryLogs.unshift(...createDeliveryLogs(inc.id, msg, Boolean(inc.reporterPhone)));

    return { incident: inc, team };
  });
}

export async function transitionIncidentStatus(
  incidentId: string,
  nextStatus: IncidentStatus,
  role: UserRole,
  note?: string,
  actorName?: string
): Promise<IncidentReport> {
  return withTransaction((state) => {
    const inc = state.incidents.find((i) => i.id === incidentId);
    if (!inc) throw new Error('NOT_FOUND');

    const check = canTransitionStatus(inc.status, nextStatus, role);
    if (!check.allowed) throw new Error(check.reason || 'FORBIDDEN');

    const now = new Date().toISOString();
    const prev = inc.status;
    inc.status = nextStatus;
    if (nextStatus === 'ACCEPTED') inc.missionStage = 'ACCEPTED';
    if (nextStatus === 'IN_PROGRESS') inc.missionStage = 'EN_ROUTE';
    if (nextStatus === 'RESOLVED') {
      inc.missionStage = 'COMPLETED';
      inc.isLiveTracking = false;
    }
    if (nextStatus === 'CANCELLED' || nextStatus === 'REJECTED') {
      inc.missionStage = 'REJECTED';
      inc.isLiveTracking = false;
    }
    inc.lastUpdatedAt = now;

    const cleanNote =
      sanitizePlainText(note, 300) || `Status updated from ${prev} to ${nextStatus}`;
    const actor = sanitizePlainText(actorName, 80) || role;

    inc.updates.push({
      timestamp: now,
      message: cleanNote,
      updatedBy: actor
    });

    inc.auditLogs = inc.auditLogs || [];
    inc.auditLogs.push({
      id: `AUD-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: now,
      action: `STATUS_${nextStatus}`,
      actor,
      role,
      previousStatus: prev,
      newStatus: nextStatus,
      details: cleanNote
    });

    if (
      (nextStatus === 'RESOLVED' || nextStatus === 'CANCELLED' || nextStatus === 'REJECTED') &&
      inc.assignedTeamId
    ) {
      const team = state.rescueTeams.find((t) => t.id === inc.assignedTeamId);
      if (team) {
        team.available = true;
        team.activeMissionId = undefined;
      }
    }

    state.notifications.unshift({
      id: `NOTIF-${crypto.randomUUID().slice(0, 8)}`,
      title: `Emergency ${inc.id} → ${nextStatus}`,
      message: cleanNote,
      timestamp: 'Just now',
      read: false,
      type: nextStatus === 'RESOLVED' ? 'info' : 'dispatch',
      incidentId: inc.id
    });

    return inc;
  });
}

export async function addSafePersonRecord(input: {
  name: string;
  phone: string;
  location: string;
  notes: string;
}): Promise<SafePersonRecord> {
  return withTransaction((state) => {
    const cleanName = sanitizePlainText(input.name, 80);
    const cleanPhone = sanitizeSafePhone(input.phone, 24);
    if (cleanName.length < 2) {
      throw new Error('Name must be at least 2 characters.');
    }
    if (!cleanPhone) {
      throw new Error('A valid phone number (minimum 5 digits) is required.');
    }
    const record: SafePersonRecord = {
      id: `SAFE-${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      phone: cleanPhone,
      location: sanitizePlainText(input.location, 160) || 'Current Safe Location',
      notes: sanitizePlainText(input.notes, 300) || 'Marked safe during disaster event',
      timestamp: new Date().toISOString()
    };
    state.safePeople.unshift(record);
    state.safePeople = state.safePeople.slice(0, 200);
    return record;
  });
}

export async function markNotificationReadRecord(notifId: string): Promise<void> {
  await withTransaction((state) => {
    const n = state.notifications.find((item) => item.id === notifId);
    if (n) n.read = true;
  });
}

function toPublicAccount(user: StaffAccountRecord): PublicAccountRecord {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    accountStatus: user.accountStatus,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt
  };
}

function normalizeEmail(email: unknown): string {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase().slice(0, 120);
}

function isValidEmailFormat(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function appendSystemAuditLog(
  state: DatabaseState,
  entry: Omit<SystemAuditLog, 'id' | 'timestamp'>
) {
  state.systemAuditLogs.unshift({
    id: `SYSAUD-${crypto.randomUUID().slice(0, 8)}`,
    timestamp: new Date().toISOString(),
    ...entry
  });
  state.systemAuditLogs = state.systemAuditLogs.slice(0, 300);
}

export async function getAuthStatusRecord(): Promise<{
  adminClaimed: boolean;
  envPasscodeConfigured: boolean;
}> {
  const state = await ensureLoaded();
  const hasAdmin = state.users.some(
    (u) => u.role === 'super_admin' && u.accountStatus === 'ACTIVE'
  );
  return {
    adminClaimed: hasAdmin,
    envPasscodeConfigured: isEnvAdminPasscodeConfigured()
  };
}

export async function claimInitialSuperAdminRecord(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthSessionUser> {
  const cleanName = sanitizePlainText(input.name, 80);
  const cleanEmail = normalizeEmail(input.email);
  if (cleanName.length < 2) {
    throw new Error('Full name must be at least 2 characters.');
  }
  if (!isValidEmailFormat(cleanEmail)) {
    throw new Error('Please enter a valid email address.');
  }
  const pwCheck = validatePasswordStrength(input.password);
  if (!pwCheck.valid) {
    throw new Error(pwCheck.error || 'Weak password.');
  }

  const passwordHash = await hashPassword(input.password);

  return withTransaction((state) => {
    const alreadyClaimed = state.users.some(
      (u) => u.role === 'super_admin' && u.accountStatus === 'ACTIVE'
    );
    if (alreadyClaimed) {
      throw new Error('FORBIDDEN: Initial Super Admin account has already been claimed.');
    }
    if (state.users.some((u) => u.email === cleanEmail)) {
      throw new Error('An account with this email already exists.');
    }

    const now = new Date().toISOString();
    const record: StaffAccountRecord = {
      id: `USR-${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      email: cleanEmail,
      role: 'super_admin',
      passwordHash,
      accountStatus: 'ACTIVE',
      createdAt: now,
      lastLoginAt: now
    };
    state.users.unshift(record);
    appendSystemAuditLog(state, {
      category: 'AUTH',
      actorId: record.id,
      actorName: record.name,
      activeRole: 'super_admin',
      action: 'FIRST_RUN_ADMIN_CLAIMED',
      targetId: record.id,
      details: `Initial Super Admin account claimed (${record.email})`
    });

    return {
      id: record.id,
      name: record.name,
      email: record.email,
      role: record.role
    };
  });
}

export async function registerCitizenRecord(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthSessionUser> {
  const cleanName = sanitizePlainText(input.name, 80);
  const cleanEmail = normalizeEmail(input.email);
  if (cleanName.length < 2) {
    throw new Error('Full name must be at least 2 characters.');
  }
  if (!isValidEmailFormat(cleanEmail)) {
    throw new Error('Please enter a valid email address.');
  }
  const pwCheck = validatePasswordStrength(input.password);
  if (!pwCheck.valid) {
    throw new Error(pwCheck.error || 'Weak password.');
  }

  const passwordHash = await hashPassword(input.password);

  return withTransaction((state) => {
    if (state.users.some((u) => u.email === cleanEmail)) {
      throw new Error('An account with this email already exists.');
    }
    const now = new Date().toISOString();
    const record: StaffAccountRecord = {
      id: `USR-${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      email: cleanEmail,
      role: 'citizen', // Always least-privilege citizen on self-registration
      passwordHash,
      accountStatus: 'ACTIVE',
      createdAt: now,
      lastLoginAt: now
    };
    state.users.push(record);
    appendSystemAuditLog(state, {
      category: 'AUTH',
      actorId: record.id,
      actorName: record.name,
      activeRole: 'citizen',
      action: 'CITIZEN_REGISTERED',
      targetId: record.id,
      details: `Least-privilege citizen account registered (${record.email})`
    });
    return {
      id: record.id,
      name: record.name,
      email: record.email,
      role: record.role
    };
  });
}

export async function authenticateUserRecord(
  emailRaw: string,
  passwordRaw: string
): Promise<AuthSessionUser | null> {
  const cleanEmail = normalizeEmail(emailRaw);
  if (!cleanEmail || typeof passwordRaw !== 'string' || !passwordRaw) {
    return null;
  }

  const state = await ensureLoaded();
  const user = state.users.find((u) => u.email === cleanEmail);
  if (!user || user.accountStatus !== 'ACTIVE') {
    return null;
  }

  const matched = await verifyPassword(passwordRaw, user.passwordHash);
  if (!matched) {
    return null;
  }

  await withTransaction((txState) => {
    const target = txState.users.find((u) => u.id === user.id);
    if (target) {
      target.lastLoginAt = new Date().toISOString();
    }
    appendSystemAuditLog(txState, {
      category: 'AUTH',
      actorId: user.id,
      actorName: user.name,
      activeRole: user.role,
      action: 'STAFF_LOGIN_SUCCESS',
      targetId: user.id,
      details: `Authenticated session started (${user.role})`
    });
  });

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role
  };
}

export async function listStaffAccountsRecord(): Promise<PublicAccountRecord[]> {
  const state = await ensureLoaded();
  return state.users.map(toPublicAccount);
}

export async function createStaffAccountRecord(
  actor: AuthSessionUser,
  input: {
    name: string;
    email: string;
    password: string;
    role: UserRole;
  }
): Promise<PublicAccountRecord> {
  if (actor.role !== 'super_admin') {
    throw new Error('FORBIDDEN: Only Super Admin can provision staff accounts.');
  }
  const cleanName = sanitizePlainText(input.name, 80);
  const cleanEmail = normalizeEmail(input.email);
  if (cleanName.length < 2) {
    throw new Error('Staff full name must be at least 2 characters.');
  }
  if (!isValidEmailFormat(cleanEmail)) {
    throw new Error('Valid staff email address is required.');
  }
  if (!PRIVILEGED_STAFF_ROLES.includes(input.role)) {
    throw new Error('Invalid staff role selected.');
  }
  const pwCheck = validatePasswordStrength(input.password);
  if (!pwCheck.valid) {
    throw new Error(pwCheck.error || 'Weak password.');
  }

  const passwordHash = await hashPassword(input.password);

  return withTransaction((state) => {
    if (state.users.some((u) => u.email === cleanEmail)) {
      throw new Error('An account with this email already exists.');
    }
    const record: StaffAccountRecord = {
      id: `USR-${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      email: cleanEmail,
      role: input.role,
      passwordHash,
      accountStatus: 'ACTIVE',
      createdAt: new Date().toISOString()
    };
    state.users.unshift(record);
    appendSystemAuditLog(state, {
      category: 'ADMIN',
      actorId: actor.id,
      actorName: actor.name,
      activeRole: actor.role,
      action: 'STAFF_ACCOUNT_CREATED',
      targetId: record.id,
      details: `Created ${record.role} account for ${record.email}`
    });
    return toPublicAccount(record);
  });
}

export async function updateStaffAccountRecord(
  actor: AuthSessionUser,
  targetUserId: string,
  patch: { accountStatus?: 'ACTIVE' | 'SUSPENDED'; role?: UserRole }
): Promise<PublicAccountRecord> {
  if (actor.role !== 'super_admin') {
    throw new Error('FORBIDDEN: Only Super Admin can modify staff accounts.');
  }

  return withTransaction((state) => {
    const target = state.users.find((u) => u.id === targetUserId);
    if (!target) throw new Error('NOT_FOUND');

    if (target.id === actor.id && patch.accountStatus === 'SUSPENDED') {
      throw new Error('FORBIDDEN: You cannot suspend your own active Super Admin session.');
    }

    const activeSuperAdmins = state.users.filter(
      (u) => u.role === 'super_admin' && u.accountStatus === 'ACTIVE'
    );
    if (
      target.role === 'super_admin' &&
      target.accountStatus === 'ACTIVE' &&
      activeSuperAdmins.length <= 1 &&
      (patch.accountStatus === 'SUSPENDED' || (patch.role && patch.role !== 'super_admin'))
    ) {
      throw new Error('FORBIDDEN: At least one active Super Admin must remain.');
    }

    if (patch.accountStatus === 'ACTIVE' || patch.accountStatus === 'SUSPENDED') {
      target.accountStatus = patch.accountStatus;
    }
    if (patch.role && (patch.role === 'citizen' || PRIVILEGED_STAFF_ROLES.includes(patch.role))) {
      target.role = patch.role;
    }

    if (target.accountStatus === 'SUSPENDED' || patch.role) {
      revokeUserSessions(target.id);
    }

    appendSystemAuditLog(state, {
      category: 'ADMIN',
      actorId: actor.id,
      actorName: actor.name,
      activeRole: actor.role,
      action: 'STAFF_ACCOUNT_UPDATED',
      targetId: target.id,
      details: `Updated ${target.email}: status=${target.accountStatus}, role=${target.role}`
    });

    return toPublicAccount(target);
  });
}

export async function listSystemAuditLogsRecord(limit = 100): Promise<SystemAuditLog[]> {
  const state = await ensureLoaded();
  return state.systemAuditLogs.slice(0, Math.max(1, Math.min(300, limit)));
}
