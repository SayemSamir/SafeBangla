/**
 * MySQL / MariaDB persistence for RESQ Bangladesh (XAMPP).
 *
 * Database name: resq_bangladesh  (override with DB_NAME in .env)
 * Enabled only when DB_ENABLED=true in .env. When MySQL is unavailable the
 * app gracefully falls back to the JSON file store (data/resq_db.json) so
 * `npm test` and offline runs never crash because of the database.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import mysql from 'mysql2/promise';
import type { DatabaseState } from './store.ts';

export const DEFAULT_DATABASE_NAME = 'resq_bangladesh';

export function getDatabaseName(): string {
  const name = (process.env.DB_NAME || '').trim();
  return name && /^[A-Za-z0-9_]+$/.test(name) ? name : DEFAULT_DATABASE_NAME;
}

export function isMysqlEnabled(): boolean {
  return (process.env.DB_ENABLED || '').trim().toLowerCase() === 'true';
}

export type MysqlStatus = 'disabled' | 'unknown' | 'ok' | 'failed';

let pool: mysql.Pool | null = null;
let initPromise: Promise<boolean> | null = null;
let status: MysqlStatus = 'unknown';
let lastError: string | null = null;

export function getMysqlStatus(): {
  enabled: boolean;
  database: string;
  host: string;
  port: number;
  status: MysqlStatus;
  error: string | null;
} {
  return {
    enabled: isMysqlEnabled(),
    database: getDatabaseName(),
    host: (process.env.DB_HOST || '127.0.0.1').trim() || '127.0.0.1',
    port: Number(process.env.DB_PORT) || 3306,
    status: isMysqlEnabled() ? status : 'disabled',
    error: lastError
  };
}

function baseConfig() {
  return {
    host: (process.env.DB_HOST || '127.0.0.1').trim() || '127.0.0.1',
    port: Number(process.env.DB_PORT) || 3306,
    user: (process.env.DB_USER || 'root').trim() || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true,
    connectTimeout: 5000,
    charset: 'utf8mb4'
  };
}

async function runSchemaFile(conn: mysql.PoolConnection): Promise<void> {
  const schemaPath = path.resolve(process.cwd(), 'database', 'schema.sql');
  try {
    const sql = await fs.readFile(schemaPath, 'utf-8');
    // CREATE DATABASE / USE are run separately; drop them from the script
    // (CREATE DATABASE may span multiple lines, so strip the whole statement).
    const cleaned = sql
      .replace(/CREATE\s+DATABASE[\s\S]*?;/i, '')
      .replace(/^\s*USE\s+[`\w]+;/im, '');
    await conn.query(cleaned);
  } catch (err) {
    throw new Error(
      `Could not apply database/schema.sql (${err instanceof Error ? err.message : err}). ` +
        'Import it manually in phpMyAdmin, then restart the server.'
    );
  }
}

/** Create the database (if needed), build tables, and open the pool. */
export async function initMysql(): Promise<boolean> {
  if (!isMysqlEnabled()) {
    status = 'disabled';
    return false;
  }
  if (pool && status === 'ok') return true;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const dbName = getDatabaseName();
    let admin: mysql.Pool | null = null;
    try {
      admin = mysql.createPool({ ...baseConfig(), database: undefined });
      await admin.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );

      pool = mysql.createPool({ ...baseConfig(), database: dbName, connectionLimit: 5 });
      // Let short-lived processes (tests, scripts) exit even with an idle pool.
      (pool as unknown as { unref?: () => void }).unref?.();
      const conn = await pool.getConnection();
      try {
        await runSchemaFile(conn);
      } finally {
        conn.release();
      }
      status = 'ok';
      lastError = null;
      return true;
    } catch (err) {
      status = 'failed';
      lastError = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.warn(
        `[RESQ] MySQL (${dbName} @ ${baseConfig().host}:${baseConfig().port}) unavailable — ` +
          `falling back to JSON file store. Start XAMPP MySQL first. Detail: ${lastError}`
      );
      if (pool) {
        await pool.end().catch(() => {});
        pool = null;
      }
      return false;
    } finally {
      if (admin) await admin.end().catch(() => {});
    }
  })();

  const ok = await initPromise;
  initPromise = null;
  return ok;
}

function toMysqlDateTime(value?: string | null): string | null {
  if (!value) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(value);
  return m ? `${m[1]} ${m[2]}` : null;
}

function parseJsonColumn(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/** Load the full application state from MySQL. Returns null when empty/unavailable. */
export async function loadStateFromMysql(): Promise<DatabaseState | null> {
  if (!(await initMysql()) || !pool) return null;
  try {
    const read = async (table: string): Promise<unknown[]> => {
      const [rows] = await pool!.query(`SELECT data FROM ${table} ORDER BY sort_order ASC`);
      return (rows as Array<{ data: unknown }>).map((r) => parseJsonColumn(r.data));
    };
    const incidents = (await read('incidents')) as DatabaseState['incidents'];
    if (!Array.isArray(incidents) || incidents.length === 0) return null;
    return {
      incidents,
      rescueTeams: (await read('rescue_teams')) as DatabaseState['rescueTeams'],
      shelters: (await read('shelters')) as DatabaseState['shelters'],
      hospitals: (await read('hospitals')) as DatabaseState['hospitals'],
      alerts: (await read('alerts')) as DatabaseState['alerts'],
      safePeople: (await read('safe_people')) as DatabaseState['safePeople'],
      notifications: (await read('notifications')) as DatabaseState['notifications'],
      deliveryLogs: (await read('delivery_logs')) as DatabaseState['deliveryLogs'],
      users: (await read('users')) as DatabaseState['users'],
      systemAuditLogs: (await read('system_audit_logs')) as DatabaseState['systemAuditLogs']
    };
  } catch (err) {
    status = 'failed';
    lastError = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.warn(`[RESQ] MySQL load failed — using JSON store. Detail: ${lastError}`);
    return null;
  }
}

async function bulkInsert(
  conn: mysql.PoolConnection,
  sql: string,
  rows: unknown[][]
): Promise<void> {
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) {
    // `INSERT ... VALUES ?` expects ONE parameter: an array of row-arrays.
    await conn.query(sql, [rows.slice(i, i + CHUNK)]);
  }
}

/** Mirror the full in-memory state into MySQL (called after every JSON persist). */
export async function syncStateToMysql(state: DatabaseState): Promise<boolean> {
  if (!isMysqlEnabled()) return false;
  if (status === 'failed' && !pool) return false;
  if (!(await initMysql()) || !pool) return false;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    for (const table of [
      'incident_updates',
      'incident_media',
      'incident_audit_logs',
      'incidents',
      'users',
      'rescue_teams',
      'shelters',
      'hospitals',
      'alerts',
      'safe_people',
      'notifications',
      'delivery_logs',
      'system_audit_logs'
    ]) {
      await conn.query(`DELETE FROM ${table}`);
    }

    await bulkInsert(
      conn,
      `INSERT INTO incidents (id, tracking_code, category, title, description, status, mission_stage,
        severity, district, upazila, division, lat, lng, affected_people, has_injured, has_trapped,
        reporter_name, reporter_phone, assigned_team_id, is_demo, data_source, incident_at, sort_order, data)
       VALUES ?`,
      state.incidents.map((inc, i) => [
        inc.id,
        inc.trackingCode || null,
        inc.category,
        inc.title.slice(0, 255),
        inc.description || null,
        inc.status,
        inc.missionStage || null,
        inc.severity || null,
        inc.location.district || null,
        inc.location.upazila || null,
        inc.location.division || null,
        inc.location.lat,
        inc.location.lng,
        inc.affectedPeople ?? 1,
        inc.hasInjured ? 1 : 0,
        inc.hasTrapped ? 1 : 0,
        inc.reporterName || null,
        inc.reporterPhone || null,
        inc.assignedTeamId || null,
        inc.isDemo ? 1 : 0,
        inc.dataSource || 'real',
        toMysqlDateTime(inc.timestamp),
        i,
        JSON.stringify(inc)
      ])
    );

    const updateRows: unknown[][] = [];
    const mediaRows: unknown[][] = [];
    const auditRows: unknown[][] = [];
    const auditIdSeen = new Set<string>();
    for (const inc of state.incidents) {
      (inc.updates || []).forEach((u, idx) => {
        updateRows.push([inc.id, idx, u.timestamp || null, u.message || null, u.updatedBy || null]);
      });
      (inc.media || []).forEach((m, idx) => {
        if (m?.id) {
          mediaRows.push([
            m.id,
            inc.id,
            m.type || null,
            (m.url || '').slice(0, 500),
            m.mimeType || null,
            (m.caption || '').slice(0, 255),
            idx,
            JSON.stringify(m)
          ]);
        }
      });
      (inc.auditLogs || []).forEach((a, idx) => {
        const key = `${inc.id}:${a.id}`;
        if (!auditIdSeen.has(key)) {
          auditIdSeen.add(key);
          auditRows.push([
            inc.id,
            a.id,
            a.action || null,
            a.actor || null,
            a.role || null,
            a.newStatus || null,
            a.details || null,
            idx,
            JSON.stringify(a)
          ]);
        }
      });
    }
    await bulkInsert(
      conn,
      `INSERT INTO incident_updates (incident_id, update_idx, updated_at, message, updated_by) VALUES ?`,
      updateRows
    );
    await bulkInsert(
      conn,
      `INSERT INTO incident_media (id, incident_id, media_type, url, mime_type, caption, sort_order, data) VALUES ?`,
      mediaRows
    );
    await bulkInsert(
      conn,
      `INSERT INTO incident_audit_logs (incident_id, audit_id, action, actor, actor_role, new_status, details, sort_order, data) VALUES ?`,
      auditRows
    );

    await bulkInsert(
      conn,
      `INSERT INTO users (id, name, email, role, password_hash, account_status, created_at, last_login_at, sort_order, data) VALUES ?`,
      state.users.map((u, i) => [
        u.id,
        u.name,
        u.email,
        u.role,
        u.passwordHash,
        u.accountStatus,
        toMysqlDateTime(u.createdAt),
        toMysqlDateTime(u.lastLoginAt),
        i,
        JSON.stringify(u)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO rescue_teams (id, name, team_type, base_district, division, contact_phone, member_count,
        available, active_mission_id, lat, lng, sort_order, data) VALUES ?`,
      state.rescueTeams.map((t, i) => [
        t.id,
        t.name,
        t.type || null,
        t.baseDistrict || null,
        t.division || null,
        t.contactPhone || null,
        t.memberCount ?? 0,
        t.available ? 1 : 0,
        t.activeMissionId || null,
        t.currentLocation?.lat ?? null,
        t.currentLocation?.lng ?? null,
        i,
        JSON.stringify(t)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO shelters (id, name, district, upazila, division, capacity, current_occupancy,
        contact_number, lat, lng, sort_order, data) VALUES ?`,
      state.shelters.map((s, i) => [
        s.id,
        s.name,
        s.district || null,
        s.upazila || null,
        s.division || null,
        s.capacity ?? 0,
        s.currentOccupancy ?? 0,
        s.contactNumber || null,
        s.lat ?? null,
        s.lng ?? null,
        i,
        JSON.stringify(s)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO hospitals (id, name, hospital_type, district, division, total_beds, available_icu_beds,
        available_general_beds, ambulance_available, contact_phone, lat, lng, sort_order, data) VALUES ?`,
      state.hospitals.map((h, i) => [
        h.id,
        h.name,
        h.type || null,
        h.district || null,
        h.division || null,
        h.totalBeds ?? 0,
        h.availableIcuBeds ?? 0,
        h.availableGeneralBeds ?? 0,
        h.ambulanceAvailable ?? 0,
        h.contactPhone || null,
        h.lat ?? null,
        h.lng ?? null,
        i,
        JSON.stringify(h)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO alerts (id, title_en, alert_type, warning_level, issued_at, expires_at, is_broadcasting, sort_order, data) VALUES ?`,
      state.alerts.map((a, i) => [
        a.id,
        (a.titleEn || '').slice(0, 255) || null,
        a.type || null,
        a.warningLevel || null,
        a.issuedAt || null,
        a.expiresAt || null,
        a.isBroadcasting ? 1 : 0,
        i,
        JSON.stringify(a)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO safe_people (id, name, phone, location, notes, recorded_at, sort_order, data) VALUES ?`,
      state.safePeople.map((p, i) => [
        p.id,
        p.name,
        p.phone || null,
        (p.location || '').slice(0, 255) || null,
        p.notes || null,
        p.timestamp || null,
        i,
        JSON.stringify(p)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO notifications (id, title, message, notif_type, is_read, incident_id, timestamp_str, sort_order, data) VALUES ?`,
      state.notifications.map((n, i) => [
        n.id,
        (n.title || '').slice(0, 255) || null,
        n.message || null,
        n.type || null,
        n.read ? 1 : 0,
        n.incidentId || null,
        n.timestamp || null,
        i,
        JSON.stringify(n)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO delivery_logs (id, incident_id, channel, status, recipient_summary, message, timestamp_str, sort_order, data) VALUES ?`,
      state.deliveryLogs.map((d, i) => [
        d.id,
        d.incidentId || null,
        d.channel || null,
        d.status || null,
        (d.recipientSummary || '').slice(0, 255) || null,
        d.message || null,
        d.timestamp || null,
        i,
        JSON.stringify(d)
      ])
    );

    await bulkInsert(
      conn,
      `INSERT INTO system_audit_logs (id, category, actor_id, actor_name, active_role, action, target_id, details, timestamp_str, sort_order, data) VALUES ?`,
      state.systemAuditLogs.map((l, i) => [
        l.id,
        l.category || null,
        l.actorId || null,
        l.actorName || null,
        l.activeRole || null,
        (l.action || '').slice(0, 100) || null,
        l.targetId || null,
        l.details || null,
        l.timestamp || null,
        i,
        JSON.stringify(l)
      ])
    );

    await conn.commit();
    status = 'ok';
    lastError = null;
    return true;
  } catch (err) {
    await conn.rollback().catch(() => {});
    status = 'failed';
    lastError = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.warn(`[RESQ] MySQL sync failed (JSON store still saved). Detail: ${lastError}`);
    return false;
  } finally {
    conn.release();
  }
}

export async function getDatabaseSummary(): Promise<{
  database: string;
  tables: Array<{ table: string; rows: number }>;
}> {
  const summary = { database: getDatabaseName(), tables: [] as Array<{ table: string; rows: number }> };
  if (!(await initMysql()) || !pool) return summary;
  const tables = [
    'users',
    'incidents',
    'incident_updates',
    'incident_media',
    'incident_audit_logs',
    'rescue_teams',
    'shelters',
    'hospitals',
    'alerts',
    'safe_people',
    'notifications',
    'delivery_logs',
    'system_audit_logs'
  ];
  for (const table of tables) {
    try {
      const [rows] = await pool.query(`SELECT COUNT(*) AS c FROM ${table}`);
      const count = Number((rows as Array<{ c: number }>)[0]?.c ?? 0);
      summary.tables.push({ table, rows: count });
    } catch {
      summary.tables.push({ table, rows: 0 });
    }
  }
  return summary;
}

export async function closeMysql(): Promise<void> {
  if (pool) {
    await pool.end().catch(() => {});
    pool = null;
  }
  status = 'unknown';
}
