/* Manokshmi CarCare - SQLite storage adapter.
 *
 * The app keeps its data in memory as 13 collections (customers, jobs, invoices,
 * ...), and used to save every record separately in IndexedDB. Here every record
 * is one row of the SQLite table  records(store, id, json).
 *
 * Safety design (lessons learned from RestroBill / BarBill):
 *  - ONE FIFO queue for every database operation -> no concurrent writers,
 *    so no "database is locked"; busy/locked errors are retried with back-off;
 *  - rapid saves of the same record are coalesced (latest in-memory value wins)
 *    and every caller's promise resolves only after the data is really on disk;
 *  - rows are written with  INSERT ... ON CONFLICT DO UPDATE  (never INSERT OR REPLACE);
 *  - a write that fails is reported through onError (the app shows a red banner)
 *    and the data stays queued, so the next save retries it - nothing is dropped;
 *  - puts are written before deletes;
 *  - restore = write every backup row first, delete leftovers only afterwards,
 *    so a crash half-way can never leave less data than before;
 *  - flushAndClose() drains pending writes before the connection is closed.
 */
(function(root, factory){
  if(typeof module === 'object' && module.exports) module.exports = factory();
  else root.CarcareSql = factory();
})(typeof self !== 'undefined' ? self : this, function(){

  function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
  function isBusy(err){ return /locked|busy/i.test((err && err.message) || String(err)); }
  var SEP = '\u0001';
  var CHUNK_ROWS = 100, CHUNK_BYTES = 4 * 1024 * 1024, PAGE = 50;

  function create(driver, opts){
    opts = opts || {};
    var coalesceMs = opts.coalesceMs == null ? 40 : opts.coalesceMs;
    var retryMs = opts.retryMs == null ? 3000 : opts.retryMs;
    var onError = opts.onError || function(){};
    var onOk = opts.onOk || function(){};
    var chain = Promise.resolve();
    var closed = false;
    var puts = {};        // key -> {store,id,obj}   latest wins
    var dels = {};        // key -> {store,id}
    var waiters = [];
    var flushScheduled = false;
    var failed = false;

    function k(store, id){ return store + SEP + id; }
    function enqueue(fn){
      if(closed) return Promise.reject(new Error('Database is closed'));
      var p = chain.then(fn);
      chain = p.catch(function(){});
      return p;
    }
    async function withRetry(fn){
      var delay = 40, last;
      for(var i = 0; i < 7; i++){
        try{ return await fn(); }
        catch(e){ last = e; if(!isBusy(e)) throw e; await sleep(delay); delay *= 2; }
      }
      throw last;
    }
    function exec(sql, params){ return withRetry(function(){ return driver.execute(sql, params || []); }); }
    function sel(sql, params){ return withRetry(function(){ return driver.select(sql, params || []); }); }

    async function writeRows(rows){            // rows: [{store,id,json}] -> chunked multi-row upsert
      var i = 0;
      while(i < rows.length){
        var ph = [], params = [], bytes = 0, n = 0, now = new Date().toISOString();
        while(i < rows.length && n < CHUNK_ROWS && (n === 0 || bytes + rows[i].json.length <= CHUNK_BYTES)){
          var r = rows[i], b = n * 4;
          ph.push('($' + (b + 1) + ',$' + (b + 2) + ',$' + (b + 3) + ',$' + (b + 4) + ')');
          params.push(r.store, r.id, r.json, now);
          bytes += r.json.length; n++; i++;
        }
        await exec('INSERT INTO records (store,id,json,updated_at) VALUES ' + ph.join(',') +
          ' ON CONFLICT(store,id) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at', params);
      }
    }
    async function deleteKeys(list){            // list: [{store,id}]
      for(var i = 0; i < list.length; i += 200){
        var part = list.slice(i, i + 200), ph = [], params = [];
        part.forEach(function(x, j){ ph.push('(store=$' + (j * 2 + 1) + ' AND id=$' + (j * 2 + 2) + ')'); params.push(x.store, x.id); });
        await exec('DELETE FROM records WHERE ' + ph.join(' OR '), params);
      }
    }

    function doFlush(){
      var myWaiters = waiters; waiters = []; flushScheduled = false;
      var putList = Object.keys(puts).map(function(x){ return puts[x]; });
      var delList = Object.keys(dels).map(function(x){ return dels[x]; });
      var putSnapshot = puts, delSnapshot = dels;
      puts = {}; dels = {};
      return (async function(){
        try{
          var rows = putList.map(function(p){ return {store: p.store, id: p.id, json: JSON.stringify(p.obj)}; }); // serialise NOW = newest state
          if(rows.length) await writeRows(rows);
          if(delList.length) await deleteKeys(delList);
          failed = false; onOk();
          myWaiters.forEach(function(w){ w.resolve(); });
        }catch(e){
          // Put the work back (unless something newer arrived meanwhile) so the next save retries it.
          Object.keys(putSnapshot).forEach(function(x){ if(!puts[x] && !dels[x]) puts[x] = putSnapshot[x]; });
          Object.keys(delSnapshot).forEach(function(x){ if(!puts[x] && !dels[x]) dels[x] = delSnapshot[x]; });
          failed = true;
          try{ onError(e); }catch(_){}
          setTimeout(function(){ if(!closed && (Object.keys(puts).length + Object.keys(dels).length)) scheduleFlush(); }, retryMs);   // automatic retry
          myWaiters.forEach(function(w){ w.reject(e); });
          throw e;
        }
      })();
    }
    function scheduleFlush(){
      if(flushScheduled) return;
      flushScheduled = true;
      setTimeout(function(){ enqueue(doFlush).catch(function(){}); }, coalesceMs);
    }
    function wait(){
      return new Promise(function(resolve, reject){ waiters.push({resolve: resolve, reject: reject}); scheduleFlush(); });
    }

    return {
      // Fails loudly if the table is missing (migration did not run).
      init: function(){ return enqueue(function(){ return sel('SELECT COUNT(*) AS n FROM records'); }); },
      put: function(store, id, obj){
        if(closed) return Promise.reject(new Error('Database is closed'));
        var key = k(store, id); delete dels[key]; puts[key] = {store: store, id: id, obj: obj};
        var p = wait(); p.catch(function(){}); return p;
      },
      del: function(store, id){
        if(closed) return Promise.reject(new Error('Database is closed'));
        var key = k(store, id); delete puts[key]; dels[key] = {store: store, id: id};
        var p = wait(); p.catch(function(){}); return p;
      },
      // Reads ONE row (used for photos, which are kept out of memory). Sees writes that are still waiting to be saved.
      get: function(store, id){
        var key = k(store, id);
        if(puts[key]) return Promise.resolve(puts[key].obj);
        return enqueue(async function(){
          var rows = await sel('SELECT json FROM records WHERE store=$1 AND id=$2', [store, id]);
          if(!rows.length) return null;
          try{ return JSON.parse(rows[0].json); }catch(e){ return null; }
        });
      },
      // Reads one store, page by page (photos make rows big).  Returns {rows:[obj], bad:n}
      getStore: function(store){
        return enqueue(async function(){
          var out = [], bad = 0, last = '';
          for(;;){
            var rows = await sel('SELECT id, json FROM records WHERE store=$1 AND id>$2 ORDER BY id LIMIT ' + PAGE, [store, last]);
            if(!rows.length) break;
            rows.forEach(function(r){ try{ out.push(JSON.parse(r.json)); }catch(e){ bad++; } });
            last = rows[rows.length - 1].id;
            if(rows.length < PAGE) break;
          }
          return {rows: out, bad: bad};
        });
      },
      // Backup restore: write every backup row, THEN delete rows that are not in the backup
      // (rows of store 'kv' whose id starts with 'snap-', and every row of store 'photos', are kept). entries: [{store,id,obj}]
      replaceAll: async function(entries){
        await this.idle();
        var rows = entries.map(function(e){ return {store: e.store, id: e.id, json: JSON.stringify(e.obj)}; });
        await enqueue(function(){ return writeRows(rows); });
        var keep = {}; entries.forEach(function(e){ keep[k(e.store, e.id)] = 1; });
        await enqueue(async function(){
          var all = await sel('SELECT store, id FROM records');
          var drop = all.filter(function(r){ return !keep[k(r.store, r.id)] && !(r.store === 'kv' && /^snap-/.test(r.id)) && r.store !== 'photos'; });
          await deleteKeys(drop);
        });
      },
      clearAll: function(){
        puts = {}; dels = {};
        return enqueue(function(){ return exec('DELETE FROM records'); });
      },
      hasFailed: function(){ return failed; },
      // Resolves when every write accepted so far has finished (or failed).
      idle: function(){
        return new Promise(function(resolve){
          function check(){
            if(flushScheduled || Object.keys(puts).length + Object.keys(dels).length){
              if(!flushScheduled && failed){ resolve(); return; }   // stuck failing: don't wait forever
              setTimeout(check, 15); return;
            }
            chain.catch(function(){}).then(resolve);
          }
          check();
        });
      },
      flushAndClose: async function(){
        await this.idle();
        await chain.catch(function(){});
        closed = true;
        if(driver.close) await driver.close();
      }
    };
  }

  return {create: create};
});
