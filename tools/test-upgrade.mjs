// An existing customer updates the app: the old database must survive a NEW migration untouched.
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { openFile, driverFor, makeT, ROOT, migrationFiles } from './_driver.mjs';
import path from 'node:path'; import os from 'node:os'; import fs from 'node:fs';
const require = createRequire(import.meta.url);
const Sql = require(path.join(ROOT, 'www/sqlite-adapter.js'));
const t = makeT('upgrade');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-up-')); const f = path.join(tmp, 'carcare.db');
// version 0.1.0 of the app writes real data
let db = openFile(f); let a = Sql.create(driverFor(db), {coalesceMs: 1}); await a.init();
for(let i = 0; i < 40; i++) await a.put('invoices', 'inv' + i, {id: 'inv' + i, total: i * 10, note: 'बिल ' + i});
await a.put('kv', 'settings', {id: 'settings', shopName: 'Shine Auto'}); await a.flushAndClose();
// version 0.2.0 ships a hypothetical NEW migration (what a future schema change looks like)
db = new DatabaseSync(f);
db.exec("ALTER TABLE records ADD COLUMN archived INTEGER NOT NULL DEFAULT 0; CREATE INDEX IF NOT EXISTS idx_records_updated ON records(updated_at);");
a = Sql.create(driverFor(db), {coalesceMs: 1}); await a.init();
const inv = await a.getStore('invoices'); t('all 40 invoices survive the migration', inv.rows.length === 40, inv.rows.length);
t('unicode survives', inv.rows.find(r => r.id === 'inv7').note === 'बिल 7');
t('settings survive', (await a.getStore('kv')).rows[0].shopName === 'Shine Auto');
await a.put('invoices', 'inv7', {id: 'inv7', total: 1}); await a.put('invoices', 'new1', {id: 'new1'}); await a.idle();
t('new adapter writes work on the upgraded schema', (await a.getStore('invoices')).rows.length === 41);
await a.replaceAll([{store: 'kv', id: 'settings', obj: {id: 'settings'}}]);
t('restore works on the upgraded schema', (await a.getStore('invoices')).rows.length === 0);
await a.flushAndClose();
// shipped migrations are numbered 0001.. without gaps, and 0001 is the one this test relies on
const files = migrationFiles(); t('migrations numbered without gaps', files.every((x, i) => x.startsWith(String(i + 1).padStart(4, '0'))), files);
try{ fs.rmSync(tmp, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}); }catch(e){ /* Windows may keep a file busy for a moment */ }
t.done(); process.exit(process.exitCode || 0);
