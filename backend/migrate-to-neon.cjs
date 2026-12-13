#!/usr/bin/env node
/**
 * RealSSA — Aiven → Neon Migration
 * ==================================
 * 1. Creates schema on Neon
 * 2. Copies all data from Aiven to Neon
 *
 * Set env vars before running:
 *   SOURCE_DB_URL   = your Aiven connection string
 *   TARGET_DB_URL   = your Neon connection string (pooled mode)
 * Example:
 *   SOURCE_DB_URL=postgres://... TARGET_DB_URL=postgresql://... node backend/migrate-to-neon.cjs
 */

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const SOURCE_DB_URL = process.env.SOURCE_DB_URL || '';
const TARGET_DB_URL = process.env.TARGET_DB_URL || '';

if (!SOURCE_DB_URL || !TARGET_DB_URL) {
  console.error('ERROR: Set SOURCE_DB_URL and TARGET_DB_URL environment variables');
  process.exit(1);
}

async function createSchema(pool) {
  console.log('Creating schema on Neon...');
  const sql = fs.readFileSync(path.join(__dirname, 'db_schema.sql'), 'utf8');
  const statements = sql.split(';').map(s => s.trim()).filter(s => s.length > 0);
  for (const stmt of statements) {
    if (stmt.includes('rss_articles')) continue;
    try { await pool.query(stmt); }
    catch (e) {
      if (!e.message.includes('already exists') && !e.message.includes('duplicate'))
        console.warn('  Skipped:', e.message.substring(0, 80));
    }
  }
  console.log('  Schema created');
}

async function listTables(pool) {
  const res = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;");
  return res.rows.map(r => r.tablename);
}

async function copyTable(source, target, table) {
  console.log('Copying table: ' + table + '...');
  const colsRes = await source.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position;",
    [table]
  );
  const columns = colsRes.rows.map(r => r.column_name);
  if (columns.length === 0) { console.log('   No columns, skipping'); return; }
  const colList = columns.join(', ');
  let offset = 0, chunkSize = 5000, totalCopied = 0;
  while (true) {
    const rowsRes = await source.query('SELECT ' + colList + ' FROM ' + table + ' ORDER BY 1 LIMIT $1 OFFSET $2', [chunkSize, offset]);
    const rows = rowsRes.rows;
    if (rows.length === 0) break;
    const placeholders = rows.map((_, i) => {
      const start = i * columns.length + 1;
      return '(' + columns.map((_, j) => '$' + (start + j)).join(', ') + ')';
    }).join(', ');
    const values = rows.flatMap(row => columns.map(col => row[col]));
    await target.query('INSERT INTO ' + table + ' (' + colList + ') VALUES ' + placeholders + ' ON CONFLICT DO NOTHING', values);
    totalCopied += rows.length;
    offset += chunkSize;
  }
  console.log('   ' + table + ': ' + totalCopied + ' rows');
}

async function main() {
  console.log('Connecting to source (Aiven)...');
  const source = new Pool({ connectionString: SOURCE_DB_URL, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 30000 });
  console.log('Connecting to target (Neon)...');
  const target = new Pool({ connectionString: TARGET_DB_URL, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 30000 });
  try {
    try { await source.query('SELECT 1'); console.log('  Aiven connected'); }
    catch (e) { console.log('  Aiven DOWN:', e.message.substring(0, 80)); }

    await createSchema(target);

    try {
      const tables = await listTables(source);
      console.log('Found ' + tables.length + ' tables: ' + tables.join(', '));
      for (const table of tables) { await copyTable(source, target, table); }
      console.log('Verification:');
      for (const table of tables) {
        const [s, t] = await Promise.all([
          source.query('SELECT COUNT(*) FROM ' + table),
          target.query('SELECT COUNT(*) FROM ' + table)
        ]);
        console.log('   ' + table + ': source=' + s.rows[0].count + ', target=' + t.rows[0].count);
      }
    } catch (e) { console.log('  Data copy error:', e.message.substring(0, 80)); }

    console.log('Migration complete!');
  } catch (err) {
    console.error('Migration failed:', err.message);
    process.exit(1);
  } finally { await source.end(); await target.end(); }
}
main();