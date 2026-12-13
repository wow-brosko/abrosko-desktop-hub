'use strict';
const {DatabaseSync}=require('node:sqlite');
const CHECKPOINT_TABLES={
 chats:['id','account','project','connector','source_thread','title','status','connected','mode','last_source_seq','boundary'],
 events:['seq','account','connector','event_id','chat_id','source_seq','kind','phase','text','hash','omitted','gap','at'],
 commands:['id','account','project','chat_id','request_id','kind','payload','hash','status','result'],
 reports:['id','account','projects','status','result','error'],
 report_members:['event_seq','report_id'],
 outbox:['id','account','projects','chat_id','type','payload','event_seq','status']
};
class Store{
 constructor(file=':memory:'){this.db=new DatabaseSync(file);this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
 CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,account TEXT NOT NULL,project TEXT NOT NULL,connector TEXT NOT NULL,source_thread TEXT NOT NULL,title TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',connected INTEGER NOT NULL DEFAULT 0,mode TEXT NOT NULL DEFAULT 'final',last_source_seq INTEGER NOT NULL DEFAULT 0,boundary INTEGER NOT NULL DEFAULT 0, UNIQUE(account,connector,source_thread));
 CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,account TEXT NOT NULL,connector TEXT NOT NULL,event_id TEXT NOT NULL,chat_id TEXT NOT NULL REFERENCES chats(id),source_seq INTEGER NOT NULL,kind TEXT NOT NULL,phase TEXT,text TEXT,hash TEXT NOT NULL,omitted INTEGER NOT NULL DEFAULT 0,gap INTEGER NOT NULL DEFAULT 0,at TEXT NOT NULL, UNIQUE(account,connector,event_id));
 CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,account TEXT NOT NULL,project TEXT NOT NULL,chat_id TEXT NOT NULL REFERENCES chats(id),request_id TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'waiting',result TEXT, UNIQUE(account,request_id));
 CREATE TABLE IF NOT EXISTS reports(id TEXT PRIMARY KEY,account TEXT NOT NULL,projects TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'offered',result TEXT,error TEXT);
 CREATE TABLE IF NOT EXISTS report_members(event_seq INTEGER PRIMARY KEY REFERENCES events(seq),report_id TEXT NOT NULL REFERENCES reports(id));
 CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,account TEXT NOT NULL,projects TEXT NOT NULL,chat_id TEXT,type TEXT NOT NULL,payload TEXT NOT NULL,event_seq INTEGER, status TEXT NOT NULL DEFAULT 'pending');
 CREATE TABLE IF NOT EXISTS restore_receipts(account TEXT PRIMARY KEY,checksum TEXT NOT NULL,imported_at TEXT NOT NULL);
 `);}
 one(sql,...args){return this.db.prepare(sql).get(...args);}
 all(sql,...args){return this.db.prepare(sql).all(...args);}
 run(sql,...args){return this.db.prepare(sql).run(...args);}
 tx(fn){this.db.exec('BEGIN IMMEDIATE');try{const result=fn();if(result&&typeof result.then==='function')throw Error('async transaction refused');this.db.exec('COMMIT');return result;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 checkpoint(account,projects){
  const selected=new Set(projects),chats=this.all('SELECT * FROM chats WHERE account=? ORDER BY id',account).filter(c=>selected.has(c.project)),ids=new Set(chats.map(c=>c.id));
  const reports=this.all('SELECT * FROM reports WHERE account=? ORDER BY id',account).filter(r=>JSON.parse(r.projects).some(p=>selected.has(p))),reportIds=new Set(reports.map(r=>r.id));
  return {chats,events:this.all('SELECT * FROM events WHERE account=? ORDER BY seq',account).filter(e=>ids.has(e.chat_id)),
   commands:this.all('SELECT * FROM commands WHERE account=? ORDER BY id',account).filter(q=>selected.has(q.project)),reports,
   report_members:this.all('SELECT * FROM report_members ORDER BY event_seq').filter(m=>reportIds.has(m.report_id)),
   outbox:this.all('SELECT * FROM outbox WHERE account=? ORDER BY id',account).filter(q=>JSON.parse(q.projects).some(p=>selected.has(p)))};
 }
 restoreCheckpoint(packet){
  const prior=this.one('SELECT * FROM restore_receipts WHERE account=?',packet.account);
  if(prior){if(prior.checksum!==packet.checksum)throw Error('checkpoint conflict');return {duplicate:true,checksum:packet.checksum,restoration:{kind:'restored_checkpoint',source_checksum:prior.checksum,imported_at:prior.imported_at}};}
  for(const table of ['chats','events','commands','reports','outbox'])if(this.one(`SELECT COUNT(*) n FROM ${table} WHERE account=?`,packet.account).n)throw Error('account not empty');
  const at=new Date().toISOString();
  for(const [table,columns] of Object.entries(CHECKPOINT_TABLES))for(const source of packet.data[table]){
   const row={...source};
   if(table==='chats')row.connected=0;
   if(table==='commands'&&row.status==='accepted')row.status='unknown';
   if(table==='outbox'&&row.status==='sending')row.status='unknown';
   if(table==='reports'&&row.status==='running'){row.status='unknown';row.error='restore_outcome_unknown';}
   this.run(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`,...columns.map(c=>row[c]));
  }
  this.run('INSERT INTO restore_receipts(account,checksum,imported_at) VALUES(?,?,?)',packet.account,packet.checksum,at);
  return {duplicate:false,checksum:packet.checksum,restoration:{kind:'restored_checkpoint',source_checksum:packet.checksum,imported_at:at}};
 }
 close(){this.db.close();}
}
module.exports={Store,CHECKPOINT_TABLES};
