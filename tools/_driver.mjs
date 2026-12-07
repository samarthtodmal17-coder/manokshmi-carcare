// Test helper: a "driver" with the same execute/select shape the Tauri SQL plugin gives the app,
// backed by Node's built-in SQLite and the REAL migration files from src-tauri/migrations.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function migrationFiles(){ return fs.readdirSync(path.join(ROOT, 'src-tauri/migrations')).filter(f => /^\d{4}_.+\.sql$/.test(f)).sort(); }
export function openFile(file, upTo){
  const db = new DatabaseSync(file);
  migrationFiles().filter((f, i) => upTo == null || i < upTo).forEach(f => db.exec(fs.readFileSync(path.join(ROOT, 'src-tauri/migrations', f), 'utf8')));
  return db;
}
const conv = s => s.replace(/\$(\d+)/g, '?$1');
export function driverFor(db, hooks = {}){
  const log = [];
  return {
    log,
    execute: async (sql, params = []) => {
      log.push(sql);
      if(hooks.beforeExecute) await hooks.beforeExecute(sql, params, log.length);
      db.prepare(conv(sql)).run(...params);
      return {};
    },
    select: async (sql, params = []) => db.prepare(conv(sql)).all(...params),
    close: async () => { try{ db.close(); }catch(e){} }
  };
}
export function makeT(title){
  let pass = 0, fail = 0;
  const t = (name, cond, extra) => { if(cond){ pass++; } else { fail++; console.log('FAIL ' + name + (extra !== undefined ? ' | ' + JSON.stringify(extra) : '')); } };
  t.done = () => { console.log(`${title}: ${pass} passed, ${fail} failed`); if(fail) process.exitCode = 1; return {pass, fail}; };
  return t;
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
