/**
 * One-time XAMPP MySQL setup:
 *   1. Creates database `resq_bangladesh` (DB_NAME in .env)
 *   2. Creates all tables from database/schema.sql
 *   3. Seeds initial incidents / teams / shelters / hospitals / alerts
 * Run: npm run db:setup   (start MySQL in XAMPP Control Panel first)
 */
import 'dotenv/config';
import {
  closeMysql,
  getDatabaseName,
  getDatabaseSummary,
  initMysql,
  syncStateToMysql
} from '../server/db.ts';
import { readState } from '../server/store.ts';

async function main() {
  const dbName = getDatabaseName();
  console.log(`\n=== RESQ Bangladesh — database setup ===`);
  console.log(`Database name : ${dbName}`);
  console.log(
    `Server        : ${process.env.DB_HOST || '127.0.0.1'}:${process.env.DB_PORT || 3306} ` +
      `as ${process.env.DB_USER || 'root'}`
  );

  const ok = await initMysql();
  if (!ok) {
    console.error(
      '\nMySQL is not reachable. Open XAMPP Control Panel and click Start next to MySQL, then retry.\n'
    );
    process.exit(1);
  }
  console.log('MySQL connected, database + tables ready.');

  const state = await readState();
  const synced = await syncStateToMysql(state);
  console.log(`Seed sync     : ${synced ? 'done' : 'FAILED (see warning above)'}`);

  const summary = await getDatabaseSummary();
  console.log(`\nDatabase "${summary.database}" — table row counts:`);
  for (const t of summary.tables) {
    console.log(`  - ${t.table.padEnd(24)} ${t.rows} rows`);
  }
  console.log(
    `\nDone. View it in phpMyAdmin: http://localhost/phpmyadmin (database: ${dbName})`
  );
  console.log(`Or check from the app:     http://localhost:3000/api/db/status\n`);

  await closeMysql();
}

main().catch(async (err) => {
  console.error('Database setup failed:', err);
  await closeMysql().catch(() => {});
  process.exit(1);
});
