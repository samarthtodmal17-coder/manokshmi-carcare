// Crash / power-cut simulation: the "process dies" right before statement N, for EVERY N.
// Then the database file is re-opened fresh (as the next app start would) and checked.
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { openFile, driverFor, makeT, ROOT } from './_driver.mjs';
import path from 'node:path'; import os from 'node:os'; import fs from 'node:fs';
const require = createRequire(import.meta.url);
const Sql = require(path.join(ROOT, 'www/sqlite-adapter.js'));
const t = makeT('crash-safety');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-crash-'));
class Kill extends Error {}
const dump = file => { const db = new DatabaseSync(file); const r = db.prepare('SELECT store,id,json FROM records ORDER BY store,id').all(); db.close(); return r; };
const canon = o => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a < b ? -1 : 1)));
const map = r => Object.fromEntries(r.map(x => [x.store + '/' + x.id, JSON.parse(x.json)]));
async function scenario(name, seedFn, actionFn, checkFn){
  // dry run to count statements
  let total = 0;
  { const f = path.join(tmp, name + '-dry.db'); const db = openFile(f); const drv = driverFor(db, {beforeExecute: async () => { total++; }}); const a = Sql.create(drv, {coalesceMs: 1}); await a.init(); total = 0; await seedFn(a); const before = total; total = 0; await actionFn(a); await a.flushAndClose(); }
  const actionStatements = total;
  for(let k = 1; k <= actionStatements + 1; k++){
    const f = path.join(tmp, name + '-' + k + '.db'); const db = openFile(f);
    let n = 0, armed = false;
    const drv = driverFor(db, {beforeExecute: async () => { if(armed && ++n === k) throw new Kill('power cut'); }});
    const a = Sql.create(drv, {coalesceMs: 1, retryMs: 99999, onError: () => {}});
    await a.init(); await seedFn(a); await a.idle(); const oldState = map(dump(f)); armed = true;
    try{ await actionFn(a); }catch(e){ /* the "crash" */ }
    // process is dead: no close(), no flush. A new start re-opens the file.
    const after = map(dump(f)); db.close();
    checkFn(k, k > actionStatements, oldState, after);
  }
  return actionStatements;
}

// A. saving a bill = invoice + customer + product + settings in ONE flush -> all-or-nothing
{ const NEW = {'invoices/i1': {id: 'i1', total: 500}, 'customers/c1': {id: 'c1', bal: 500}, 'products/p1': {id: 'p1', stock: 9}, 'kv/settings': {id: 'settings', nextInv: 2}};
  const OLD = {'customers/c1': {id: 'c1', bal: 0}, 'products/p1': {id: 'p1', stock: 10}, 'kv/settings': {id: 'settings', nextInv: 1}};
  const n = await scenario('bill',
    async a => { await a.put('customers', 'c1', OLD['customers/c1']); await a.put('products', 'p1', OLD['products/p1']); await a.put('kv', 'settings', OLD['kv/settings']); },
    async a => { await Promise.all([a.put('invoices', 'i1', NEW['invoices/i1']), a.put('customers', 'c1', NEW['customers/c1']), a.put('products', 'p1', NEW['products/p1']), a.put('kv', 'settings', NEW['kv/settings'])]); },
    (k, complete, old, now) => { const isOld = canon(now) === canon(old), isNew = canon(now) === canon(NEW);
      t(`bill save, power cut before statement ${k}: all-old or all-new`, isOld || isNew, now); if(complete) t('bill save completes when not killed', isNew); });
  t('bill save is a single atomic statement', n === 1, n); }

// B. restore from backup: killed at EVERY statement - no row that is in the backup is ever missing
{ const oldRows = {'customers/c1': {id: 'c1', v: 'old'}, 'customers/c2': {id: 'c2', v: 'old'}, 'customers/c3': {id: 'c3', v: 'old'}, 'invoices/i1': {id: 'i1', v: 'old'}, 'invoices/i2': {id: 'i2', v: 'old'}, 'kv/settings': {id: 'settings', shopName: 'Old'}, 'kv/snap-2026-01-01': {id: 'snap-2026-01-01'}};
  const entries = [{store: 'customers', id: 'c2', obj: {id: 'c2', v: 'new'}}, {store: 'customers', id: 'c4', obj: {id: 'c4', v: 'new'}}, {store: 'invoices', id: 'i1', obj: {id: 'i1', v: 'new'}}, {store: 'kv', id: 'settings', obj: {id: 'settings', shopName: 'New'}}];
  const keys = entries.map(e => e.store + '/' + e.id);
  const n = await scenario('restore',
    async a => { for(const [k, v] of Object.entries(oldRows)){ const [s, i] = k.split('/'); await a.put(s, i, v); } },
    async a => { await a.replaceAll(entries); },
    (k, complete, old, now) => {
      const oldAndNew = entries.filter(e => (e.store + '/' + e.id) in old);
      t(`restore, power cut before statement ${k}: no backup row that existed is lost`, oldAndNew.every(e => { const v = now[e.store + '/' + e.id]; return v && (JSON.stringify(v) === JSON.stringify(e.obj) || JSON.stringify(v) === JSON.stringify(old[e.store + '/' + e.id])); }), now);
      t(`restore, kill ${k}: no old row vanishes before the new ones are written`, Object.keys(old).every(x => x in now) || keys.every(x => JSON.stringify(now[x]) === JSON.stringify(entries.find(e => e.store + '/' + e.id === x).obj)), now);
      t(`restore, kill ${k}: daily snapshot kept`, 'kv/snap-2026-01-01' in now);
      if(complete){ const exact = Object.keys(now).sort().join(','); t('restore completes exactly', exact === 'customers/c2,customers/c4,invoices/i1,kv/settings,kv/snap-2026-01-01', exact); }
    });
  t('restore statement count as designed (1 write + deletes)', n >= 2, n); }

// C. a very large save is split into chunks - each chunk is all-or-nothing, never a half-written row
{ const N = 230; const seed = async a => { await a.put('kv', 'settings', {id: 'settings'}); };
  await scenario('big', seed, async a => { await Promise.all(Array.from({length: N}, (_, i) => a.put('customers', 'c' + String(i).padStart(3, '0'), {id: 'c' + i, pad: 'x'.repeat(50)}))); },
    (k, complete, old, now) => { const c = Object.keys(now).filter(x => x.startsWith('customers/')).length;
      t(`big save, kill ${k}: whole chunks only (${c} rows)`, [0, 100, 200, 230].includes(c), c);
      t(`big save, kill ${k}: every stored row is complete JSON`, Object.values(now).every(v => v && v.id)); if(complete) t('big save completes', c === N, c); }); }

// D. kill during the very FIRST statement of a restore, then a second restore attempt succeeds (idempotent)
{ const f = path.join(tmp, 'again.db'); const db = openFile(f); let armed = true, n = 0;
  const drv = driverFor(db, {beforeExecute: async () => { if(armed && ++n === 1) throw new Kill('cut'); }});
  const a = Sql.create(drv, {coalesceMs: 1, onError: () => {}}); await a.init(); await a.put('customers', 'old', {id: 'old'}).catch(() => {});
  await a.replaceAll([{store: 'customers', id: 'n1', obj: {id: 'n1'}}]).catch(() => {}); armed = false;
  await a.replaceAll([{store: 'customers', id: 'n1', obj: {id: 'n1'}}]);
  t('second restore after a crashed one gives exact backup', Object.keys(map(dump(f))).join() === 'customers/n1', Object.keys(map(dump(f)))); db.close(); }
try{ fs.rmSync(tmp, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}); }catch(e){ /* Windows may keep a file busy for a moment; harmless temp files */ }
t.done(); process.exit(process.exitCode || 0);
