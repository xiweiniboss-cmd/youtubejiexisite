import {DatabaseSync} from 'node:sqlite';
// Real SQLite, not a fake successful admission: SQL predicates run unchanged.
export function sqliteD1(){
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE rate_counter(k TEXT PRIMARY KEY,n INTEGER NOT NULL DEFAULT 0,last INTEGER NOT NULL DEFAULT 0,exp INTEGER NOT NULL) WITHOUT ROWID;
 CREATE TABLE blocklist(type TEXT,value TEXT,note TEXT DEFAULT '',created_at INTEGER DEFAULT 0,PRIMARY KEY(type,value));
 CREATE TABLE parse_log(id INTEGER PRIMARY KEY,ts INTEGER,site TEXT,url TEXT,ok INTEGER,status INTEGER,reason TEXT,ip TEXT,country TEXT,region TEXT,city TEXT,device_id TEXT,ua TEXT,fp TEXT);`);
 return {db,
   async batch(statements) {
     db.exec('BEGIN');
     try {
       const results = statements.map(statement => ({success:true, results:statement.rows()}));
       db.exec('COMMIT');
       return results;
     } catch (error) {
       db.exec('ROLLBACK');
       throw error;
     }
   },
   prepare(sql) {
     let args = [];
     return {
       bind(...values) { args = values; return this; },
       rows() { return db.prepare(sql).all(...args); },
       async first() {
         const row = db.prepare(sql).get(...args);
         return row ? {...row} : null;
       },
       async all() { return {results:this.rows()}; },
       async run() {
         const result = db.prepare(sql).run(...args);
         return {success:true,meta:{changes:Number(result.changes)}};
       },
     };
   }
 };
}
export function testRequest(r){if(r.headers.has('cf-connecting-ip'))return r;const h=new Headers(r.headers);h.set('cf-connecting-ip','203.0.113.11');return new Request(r,{headers:h});}
