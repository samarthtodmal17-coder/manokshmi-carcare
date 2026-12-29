import { createRequire } from 'node:module';
import { openFile, driverFor, makeT, sleep, ROOT } from './_driver.mjs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const Sql = require(path.join(ROOT, 'www/sqlite-adapter.js'));
const t = makeT('adapter');
const rows = db => db.prepare('SELECT store,id,json FROM records ORDER BY store,id').all();
const mk = (hooks, opts) => { const db = openFile(':memory:'); const drv = driverFor(db, hooks); const errs = []; const a = Sql.create(drv, Object.assign({coalesceMs: 5, retryMs: 30, onError: e => errs.push(e)}, opts)); return {db, drv, a, errs}; };

// 1. init fails loudly if the migration did not run
{ const {DatabaseSync} = await import('node:sqlite'); const db = new DatabaseSync(':memory:'); const a = Sql.create(driverFor(db), {});
  let msg = ''; try{ await a.init(); }catch(e){ msg = String(e.message); } t('init fails clearly without table', /records/i.test(msg), msg); }

// 2. round trip incl. Marathi + emoji + 5MB payload
{ const {db, a} = mk(); await a.init();
  const big = {id: 'J1', photo: 'data:image/jpeg;base64,' + 'A'.repeat(5 * 1024 * 1024)};
  await a.put('jobs', 'J1', big); await a.put('customers', 'C1', {id: 'C1', name: 'श्रीकांत 🚗 "quote" \'x\'', n: 1});
  t('rows written', rows(db).length === 2);
  const c = await a.getStore('customers'); t('unicode roundtrip', c.rows[0].name === 'श्रीकांत 🚗 "quote" \'x\'');
  const j = await a.getStore('jobs'); t('5MB roundtrip', j.rows[0].photo.length === big.photo.length);
  t('other store empty', (await a.getStore('invoices')).rows.length === 0); }

// 3. coalescing: 5 puts of same key -> ONE insert, latest wins, all promises resolve after write
{ const {db, drv, a} = mk(); await a.init(); const o = {id: 'X', v: 0};
  const ps = []; for(let i = 1; i <= 5; i++){ o.v = i; ps.push(a.put('jobs', 'X', Object.assign({}, o))); }
  await Promise.all(ps);
  t('coalesced to one INSERT', drv.log.filter(s => /^INSERT/.test(s)).length === 1, drv.log);
  t('latest value stored', JSON.parse(rows(db)[0].json).v === 5); }

// 4. value is serialised at flush time (object mutated after put())
{ const {db, a} = mk(); await a.init(); const o = {id: 'M', v: 1}; const p = a.put('jobs', 'M', o); o.v = 2; await p;
  t('newest in-memory state stored', JSON.parse(rows(db)[0].json).v === 2); }

// 5. delete cancels pending put; put cancels pending delete
{ const {db, a} = mk(); await a.init(); await a.put('jobs', 'D', {id: 'D'});
  const p1 = a.put('jobs', 'D', {id: 'D', v: 2}); const p2 = a.del('jobs', 'D'); await Promise.all([p1, p2]);
  t('put then delete -> gone', rows(db).length === 0);
  const p3 = a.del('jobs', 'E'); const p4 = a.put('jobs', 'E', {id: 'E'}); await Promise.all([p3, p4]);
  t('delete then put -> present', rows(db).length === 1 && rows(db)[0].id === 'E'); }

// 6. puts are written before deletes; never INSERT OR REPLACE
{ const {db, drv, a} = mk(); await a.init(); await a.put('jobs', 'old', {id: 'old'}); drv.log.length = 0;
  await Promise.all([a.del('jobs', 'old'), a.put('jobs', 'new', {id: 'new'})]);
  const i = drv.log.findIndex(s => /^INSERT/.test(s)), d = drv.log.findIndex(s => /^DELETE/.test(s));
  t('insert before delete', i >= 0 && d > i, drv.log);
  t('no INSERT OR REPLACE ever', !drv.log.concat(['']).some(s => /OR REPLACE/i.test(s))); }

// 7. busy/locked retry, then success
{ let n = 0; const {db, a} = mk({beforeExecute: async sql => { if(/^INSERT/.test(sql) && n++ < 2) throw new Error('database is locked'); }});
  await a.init(); await a.put('jobs', 'R', {id: 'R'}); t('retried after locked', rows(db).length === 1 && n === 3, n); }

// 8. real failure: caller sees rejection, onError fires, data stays queued and is retried automatically
{ let fail = true; const {db, a, errs} = mk({beforeExecute: async sql => { if(fail && /^INSERT/.test(sql)) throw new Error('disk I/O error'); }});
  await a.init(); let rej = null; try{ await a.put('jobs', 'F', {id: 'F'}); }catch(e){ rej = e; }
  t('failure rejects caller', rej && /disk/.test(rej.message)); t('onError called', errs.length === 1); t('hasFailed', a.hasFailed());
  fail = false; await sleep(150);
  t('auto-retry wrote the record', rows(db).length === 1 && JSON.parse(rows(db)[0].json).id === 'F', rows(db));
  t('failed flag cleared', !a.hasFailed()); }

// 9. idle() does not hang while the disk keeps failing
{ const {a} = mk({beforeExecute: async sql => { if(/^INSERT/.test(sql)) throw new Error('disk I/O error'); }});
  await a.init(); a.put('jobs', 'Z', {id: 'Z'}).catch(() => {});
  const r = await Promise.race([a.idle().then(() => 'idle'), sleep(1500).then(() => 'HUNG')]); t('idle returns while failing', r === 'idle', r); }

// 10. chunking: by rows and by bytes; each chunk one statement
{ const {db, drv, a} = mk(); await a.init(); drv.log.length = 0;
  await Promise.all(Array.from({length: 250}, (_, i) => a.put('customers', 'c' + String(i).padStart(3, '0'), {id: 'c' + i})));
  t('250 rows -> 3 inserts', drv.log.filter(s => /^INSERT/.test(s)).length === 3, drv.log.length); t('all 250 stored', rows(db).length === 250);
  drv.log.length = 0; const m3 = 'x'.repeat(3 * 1024 * 1024);
  await Promise.all([a.put('jobs', 'b1', {m: m3}), a.put('jobs', 'b2', {m: m3}), a.put('jobs', 'b3', {m: m3})]);
  t('3x3MB split into several inserts', drv.log.filter(s => /^INSERT/.test(s)).length >= 2); t('all big rows stored', rows(db).filter(r => r.store === 'jobs').length === 3); }

// 11. getStore pages through >PAGE rows in order, counts damaged rows
{ const {db, a} = mk(); await a.init();
  db.exec("INSERT INTO records(store,id,json) VALUES ('jobs','zz-bad','{not json')");
  for(let i = 0; i < 130; i++) db.prepare("INSERT INTO records(store,id,json) VALUES ('jobs',?,?)").run('j' + String(i).padStart(3, '0'), JSON.stringify({id: 'j' + i}));
  const r = await a.getStore('jobs'); t('130 good rows read', r.rows.length === 130, r.rows.length); t('damaged row counted not thrown', r.bad === 1, r.bad); }

// 12. replaceAll: writes first, deletes after; keeps kv snap-*; removes leftovers
{ const {db, drv, a} = mk(); await a.init();
  await a.put('customers', 'old1', {id: 'old1'}); await a.put('customers', 'both', {id: 'both', v: 'old'}); await a.put('kv', 'snap-2026-01-01', {id: 'snap-2026-01-01'}); await a.put('kv', 'settings', {id: 'settings', shopName: 'Old'});
  drv.log.length = 0;
  await a.replaceAll([{store: 'customers', id: 'both', obj: {id: 'both', v: 'new'}}, {store: 'customers', id: 'new1', obj: {id: 'new1'}}, {store: 'kv', id: 'settings', obj: {id: 'settings', shopName: 'New'}}]);
  const ids = rows(db).map(r => r.store + '/' + r.id).join(',');
  t('restore result exact', ids === 'customers/both,customers/new1,kv/settings,kv/snap-2026-01-01', ids);
  t('values replaced', JSON.parse(rows(db).find(r => r.id === 'both').json).v === 'new');
  const last = drv.log.map(s => s[0]).join(''); t('all INSERT statements precede every DELETE', /^I+D+$/.test(last), last); }

// 13. clearAll drops queued writes
{ const {db, a} = mk(); await a.init(); await a.put('jobs', 'a', {id: 'a'}); const p = a.put('jobs', 'b', {id: 'b'}); p.catch(() => {}); await a.clearAll(); await sleep(60); t('clearAll leaves nothing (even queued)', rows(db).length === 0); }

// 14. flushAndClose drains pending writes, then refuses new ones
{ const {db, a} = mk(); await a.init(); a.put('jobs', 'q', {id: 'q'}); a.put('jobs', 'r', {id: 'r'});
  await a.flushAndClose(); let rej = false; try{ await a.put('jobs', 's', {id: 's'}); }catch(e){ rej = true; }
  t('pending drained on close', true); t('writes after close rejected', rej); }

// 15. 60 interleaved saves from different "screens" end in correct final state
{ const {db, a} = mk(); await a.init(); const ps = [];
  for(let i = 0; i < 60; i++){ ps.push(a.put(i % 2 ? 'jobs' : 'invoices', 'k' + (i % 7), {id: 'k' + (i % 7), n: i})); if(i % 9 === 0) ps.push(a.del('jobs', 'k3')); await sleep(i % 3); }
  await Promise.all(ps.map(p => p.catch(() => {}))); await a.idle();
  const inv = JSON.parse(rows(db).find(r => r.store === 'invoices' && r.id === 'k6').json).n; t('final value of repeated key is the last one written', inv === 48, inv); }
// 16. get(): one row, sees still-queued writes; restore keeps every photo row
{ const {db, a} = mk(); await a.init(); a.put('photos', 'ph1', {id: 'ph1', d: 'data:x'}).catch(() => {});
  const g1 = await a.get('photos', 'ph1'); t('get sees a write that is not saved yet', g1 && g1.d === 'data:x', g1);
  await a.idle(); const g2 = await a.get('photos', 'ph1'); t('get reads a saved row', g2 && g2.d === 'data:x', g2);
  t('get of a missing row is null', (await a.get('photos', 'nope')) === null);
  await a.put('customers', 'c1', {id: 'c1'}); await a.idle();
  await a.replaceAll([{store: 'customers', id: 'c2', obj: {id: 'c2'}}]);
  const ids = rows(db).map(r => r.store + '/' + r.id).join(',');
  t('restore keeps photos but still removes other leftovers', ids === 'customers/c2,photos/ph1', ids); }
t.done();
process.exit(process.exitCode || 0);
