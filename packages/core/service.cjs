'use strict';
const crypto=require('node:crypto'),C=require('./contracts.cjs'),stream=require('./stream.cjs');
const {CHECKPOINT_TABLES}=require('./store.cjs');
function sealed(value,keys){C.object(value,keys);if(keys.some(k=>!Object.hasOwn(value,k)))C.fail('invalid_checkpoint');}
function need(ok){if(!ok)C.fail('invalid_checkpoint');}
function integer(x,min=0){need(Number.isSafeInteger(x)&&x>=min);}
function hash(x){need(typeof x==='string'&&/^[a-f0-9]{64}$/.test(x));}
function timestamp(x){need(typeof x==='string'&&/^\d{4}-\d\d-\d\dT/.test(x)&&Number.isFinite(Date.parse(x)));}
function projectList(value){need(Array.isArray(value)&&value.length>0&&value.length<=100);value.forEach(C.id);need(new Set(value).size===value.length);return value;}
function json(value){need(typeof value==='string');try{return JSON.parse(value);}catch(_){C.fail('invalid_checkpoint');}}
function validateCheckpoint(p,packet){
 sealed(packet,['schema_version','account','projects','captured_at','restoration','data','checksum']);
 need(packet.schema_version==='1.0');C.id(packet.account);if(packet.account!==p.account)C.fail('forbidden',403);
 const projects=projectList(packet.projects);if(!projects.every(x=>p.projects.includes(x)))C.fail('forbidden',403);
 timestamp(packet.captured_at);hash(packet.checksum);
 if(packet.restoration!==null){sealed(packet.restoration,['kind','source_checksum','imported_at']);need(packet.restoration.kind==='restored_checkpoint');hash(packet.restoration.source_checksum);timestamp(packet.restoration.imported_at);}
 sealed(packet.data,Object.keys(CHECKPOINT_TABLES));
 const body={...packet};delete body.checksum;let serialized;try{serialized=JSON.stringify(body);}catch(_){C.fail('invalid_checkpoint');}
 need(Buffer.byteLength(serialized)<=2000000);C.text(serialized,2000000);need(C.digest(body)===packet.checksum);
 let count=0;const numeric=new Set(['seq','source_seq','last_source_seq','boundary','connected','omitted','gap','event_seq']);
 const nullable=new Set(['phase','text','result','error','chat_id','event_seq']);
 for(const [table,columns] of Object.entries(CHECKPOINT_TABLES)){
  const rows=packet.data[table];need(Array.isArray(rows));count+=rows.length;need(count<=10000);
  for(const row of rows){sealed(row,columns);for(const key of columns){const value=row[key];
    if(value===null){need(nullable.has(key)&&!(key==='chat_id'&&table!=='outbox'));continue;}
    if(numeric.has(key)){integer(value,['seq','source_seq','event_seq'].includes(key)?1:0);if(['connected','omitted','gap'].includes(key))need(value===0||value===1);}
    else need(typeof value==='string');
   }if(Object.hasOwn(row,'account'))need(row.account===packet.account);
  }
 }
 const {chats,events,commands,reports,report_members,outbox}=packet.data;
 function unique(rows,key){const values=rows.map(r=>r[key]);need(new Set(values).size===values.length);}
 for(const rows of [chats,commands,reports,outbox]){unique(rows,'id');rows.forEach(r=>C.id(r.id));}
 unique(events,'seq');unique(commands,'request_id');unique(report_members,'event_seq');
 const cm=new Map(chats.map(c=>[c.id,c])),em=new Map(events.map(e=>[e.seq,e])),rm=new Map(reports.map(r=>[r.id,r]));
 for(const c of chats){need(projects.includes(c.project));C.id(c.connector);C.id(c.source_thread);C.text(c.title,160);need(['active','archived','deleted'].includes(c.status));need(['all','final','decisions'].includes(c.mode));}
 for(const e of events){const c=cm.get(e.chat_id);need(!!c&&c.connector===e.connector&&e.source_seq<=c.last_source_seq);timestamp(e.at);
  const source={event_id:e.event_id,chat_id:e.chat_id,source_seq:e.source_seq,kind:e.kind};if(e.kind==='public_message'){source.phase=e.phase;source.text=e.text;}else need(e.phase===null&&e.text===null);
  C.event(source);hash(e.hash);need(C.digest(source)===e.hash);
 }
 const eventKeys=events.map(e=>JSON.stringify([e.connector,e.event_id])),sourceKeys=events.map(e=>JSON.stringify([e.chat_id,e.source_seq]));need(new Set(eventKeys).size===events.length&&new Set(sourceKeys).size===events.length);
 const bindings=chats.map(c=>JSON.stringify([c.connector,c.source_thread]));need(new Set(bindings).size===chats.length);
 for(const q of commands){const c=cm.get(q.chat_id);need(!!c&&q.project===c.project);C.id(q.request_id);need(['waiting','accepted','completed','failed','unknown','invalidated'].includes(q.status));if(q.result!==null&&q.result!=='')C.text(q.result,1200);
  const d=json(q.payload);C.object(d,['request_id','chat_id','kind','text','answer','scope','revision']);need(d.request_id===q.request_id&&d.chat_id===q.chat_id&&d.kind===q.kind);
  if(q.kind==='message'){sealed(d,['request_id','chat_id','kind','text']);C.text(d.text);}else{need(q.kind==='decision');sealed(d,['request_id','chat_id','kind','answer','scope','revision']);need(['allow','deny','clarify'].includes(d.answer));C.text(d.scope,1200);C.id(d.revision);}
  hash(q.hash);need(C.digest(d)===q.hash);if(c.status==='deleted')need(q.status!=='waiting');
 }
 for(const r of reports){const ps=projectList(json(r.projects));if(!ps.every(x=>projects.includes(x)))C.fail('forbidden',403);need(['offered','queued','skipped','running','completed','unknown'].includes(r.status));if(r.result!==null)C.text(r.result,2500);if(r.error!==null)C.text(r.error,160);if(r.status==='completed')need(r.result!==null);}
 for(const m of report_members){const e=em.get(m.event_seq),r=rm.get(m.report_id);need(!!e&&!!r&&e.kind==='public_message'&&e.omitted===1&&json(r.projects).includes(cm.get(e.chat_id).project));}
 for(const r of reports){const members=report_members.filter(m=>m.report_id===r.id);need(members.length>0);const actual=[...new Set(members.map(m=>cm.get(em.get(m.event_seq).chat_id).project))].sort();need(C.digest(actual)===C.digest(json(r.projects).sort()));}
 for(const q of outbox){const ps=projectList(json(q.projects));if(!ps.every(x=>projects.includes(x)))C.fail('forbidden',403);need(['pending','sending','sent','unknown','cancelled'].includes(q.status));const d=json(q.payload);
  if(q.type==='message'){sealed(d,['chat_id','chat','phase','text']);const e=em.get(q.event_seq),c=cm.get(q.chat_id);need(!!e&&!!c&&e.chat_id===c.id&&d.chat_id===c.id&&d.chat===c.title&&d.phase===e.phase&&d.text===e.text&&ps.length===1&&ps[0]===c.project);if(c.status==='deleted')need(q.status!=='pending');}
  else{need(['report_offer','report'].includes(q.type));sealed(d,q.type==='report_offer'?['report_id','count']:['report_id','text']);const r=rm.get(d.report_id);need(!!r&&q.chat_id===null&&q.event_seq===null&&C.digest(ps.slice().sort())===C.digest(json(r.projects).sort()));if(q.type==='report_offer'){integer(d.count,1);need(d.count===report_members.filter(m=>m.report_id===r.id).length);}else{C.text(d.text,2500);need(d.text===r.result);}}
 }
 return packet;
}
class Service{
 constructor(store){this.store=store;}
 exportState(p,projects=p.projects){C.role(p,'owner');projectList(projects);if(!projects.every(x=>p.projects.includes(x)))C.fail('forbidden',403);
  return this.store.tx(()=>{const old=this.store.one('SELECT * FROM restore_receipts WHERE account=?',p.account);
   const body={schema_version:'1.0',account:p.account,projects:[...projects].sort(),captured_at:new Date().toISOString(),restoration:old?{kind:'restored_checkpoint',source_checksum:old.checksum,imported_at:old.imported_at}:null,data:JSON.parse(JSON.stringify(this.store.checkpoint(p.account,projects)))};
   const packet={...body,checksum:C.digest(body)};validateCheckpoint(p,packet);return packet;});
 }
 importState(p,packet){C.role(p,'owner');validateCheckpoint(p,packet);try{return this.store.tx(()=>this.store.restoreCheckpoint(packet));}catch(error){if(error instanceof C.HubError)throw error;C.fail('checkpoint_conflict',409);}}
 chat(p,id){C.id(id);return C.scope(p,this.store.one('SELECT * FROM chats WHERE id=?',id));}
 list(p){C.principal(p);return this.store.all("SELECT * FROM chats WHERE account=? AND status='active'",p.account).filter(c=>p.projects.includes(c.project)&&(p.role!=='connector'||c.connector===p.connector));}
 register(p,d){C.role(p,'owner');C.object(d,['project','connector','source_thread','title']);C.id(d.project);C.id(d.connector);C.id(d.source_thread);C.text(d.title,160);if(!p.projects.includes(d.project))C.fail('forbidden',403);return this.store.tx(()=>{const old=this.store.one('SELECT * FROM chats WHERE account=? AND connector=? AND source_thread=?',p.account,d.connector,d.source_thread);if(old){C.scope(p,old);if(old.project!==d.project||old.title!==d.title)C.fail('binding_conflict',409);return old;}const id=crypto.randomUUID();this.store.run('INSERT INTO chats(id,account,project,connector,source_thread,title) VALUES(?,?,?,?,?,?)',id,p.account,d.project,d.connector,d.source_thread,d.title);return this.chat(p,id);});}
 ingest(p,e){C.role(p,'connector');C.event(e);return this.store.tx(()=>{const chat=this.chat(p,e.chat_id);if(chat.connector!==p.connector)C.fail('forbidden',403);const hash=C.digest(e),old=this.store.one('SELECT * FROM events WHERE account=? AND connector=? AND event_id=?',p.account,p.connector,e.event_id);if(old){if(old.hash!==hash)C.fail('event_id_conflict',409);return {duplicate:true,seq:old.seq};}if(chat.status==='deleted'&&e.kind!=='chat_deleted')C.fail('chat_deleted',410);if(e.source_seq<=chat.last_source_seq)C.fail('stale_source_event',409);const gap=e.source_seq>chat.last_source_seq+1?1:0;
 const r=this.store.run('INSERT INTO events(account,connector,event_id,chat_id,source_seq,kind,phase,text,hash,omitted,gap,at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',p.account,p.connector,e.event_id,chat.id,e.source_seq,e.kind,e.phase||null,e.text||null,hash,e.kind==='public_message'&&(chat.mode!=='all'||chat.status!=='active')?1:0,gap,new Date().toISOString());const seq=Number(r.lastInsertRowid);
 this.store.run('UPDATE chats SET last_source_seq=? WHERE id=?',e.source_seq,chat.id);
 if(e.kind==='public_message'&&chat.status==='active')stream.emit(this.store,chat,e,seq);
 if(e.kind==='connector_offline'||e.kind==='connector_online')this.store.run('UPDATE chats SET connected=? WHERE id=?',e.kind==='connector_online'?1:0,chat.id);
 if(e.kind==='chat_deleted'){this.store.run("UPDATE chats SET status='deleted' WHERE id=?",chat.id);this.store.run("UPDATE commands SET status='invalidated' WHERE chat_id=? AND status='waiting'",chat.id);this.store.run("UPDATE outbox SET status='cancelled' WHERE chat_id=? AND status='pending'",chat.id);}
 if(e.kind==='chat_archived')this.store.run("UPDATE chats SET status='archived' WHERE id=?",chat.id);
 if(e.kind==='chat_restored'){if(chat.status==='deleted')C.fail('chat_deleted',410);this.store.run("UPDATE chats SET status='active' WHERE id=?",chat.id);}
 return {duplicate:false,seq,gap:!!gap};});}
 command(p,d){C.role(p,'owner');C.object(d,['request_id','chat_id','kind','text','answer','scope','revision']);C.id(d.request_id);C.id(d.chat_id);if(d.kind==='message'){C.text(d.text);if(d.answer!==undefined||d.scope!==undefined||d.revision!==undefined)C.fail('invalid_command');}else if(d.kind==='decision'){if(!['allow','deny','clarify'].includes(d.answer))C.fail('invalid_decision');C.text(d.scope,1200);C.id(d.revision);if(d.text!==undefined)C.fail('invalid_command');}else C.fail('invalid_command');return this.store.tx(()=>{const chat=this.chat(p,d.chat_id);if(chat.status!=='active')C.fail('chat_unavailable',410);const hash=C.digest(d),old=this.store.one('SELECT * FROM commands WHERE account=? AND request_id=?',p.account,d.request_id);if(old){if(old.hash!==hash)C.fail('request_conflict',409);return old;}const id=crypto.randomUUID();this.store.run('INSERT INTO commands(id,account,project,chat_id,request_id,kind,payload,hash) VALUES(?,?,?,?,?,?,?,?)',id,p.account,chat.project,chat.id,d.request_id,d.kind,JSON.stringify(d),hash);return this.store.one('SELECT * FROM commands WHERE id=?',id);});}
 inbox(p){C.role(p,'connector');return this.store.all("SELECT x.* FROM commands x JOIN chats c ON c.id=x.chat_id WHERE x.account=? AND c.connector=? AND x.status='waiting'",p.account,p.connector).filter(x=>p.projects.includes(x.project));}
 claimCommand(p,id){C.role(p,'connector');C.id(id);return this.store.tx(()=>{const q=this.store.one('SELECT * FROM commands WHERE id=?',id);if(!q)C.fail('not_found',404);const c=this.chat(p,q.chat_id);if(c.connector!==p.connector)C.fail('forbidden',403);if(q.status!=='waiting')return null;this.store.run("UPDATE commands SET status='accepted' WHERE id=?",id);return this.store.one('SELECT * FROM commands WHERE id=?',id);});}
 ackCommand(p,id,status,result=''){C.role(p,'connector');if(!['completed','failed','unknown'].includes(status))C.fail('invalid_ack');if(typeof result!=='string')C.fail('invalid_ack');if(result)C.text(result,1200);return this.store.tx(()=>{const q=this.store.one('SELECT * FROM commands WHERE id=?',C.id(id));if(!q)C.fail('not_found',404);const c=this.chat(p,q.chat_id);if(c.connector!==p.connector)C.fail('forbidden',403);if(q.status===status&&q.result===result)return q;if(q.status!=='accepted')C.fail('ack_conflict',409);this.store.run('UPDATE commands SET status=?,result=? WHERE id=?',status,result,id);return this.store.one('SELECT * FROM commands WHERE id=?',id);});}
 setMode(p,id,mode){return stream.setMode(this.store,p,id,mode);}
 report(p){C.role(p,'owner');return this.store.tx(()=>stream.offer(this.store,p));}
 reportAction(p,id,action){C.role(p,'owner');if(!['make','skip'].includes(action))C.fail('invalid_action');return this.store.tx(()=>{const q=this.store.one('SELECT * FROM reports WHERE id=?',C.id(id));this.reportScope(p,q);if(q.status!=='offered')return {id,status:q.status};this.store.run('UPDATE reports SET status=? WHERE id=?',action==='make'?'queued':'skipped',id);return {id,status:action==='make'?'queued':'skipped'};});}
 reportScope(p,q){C.principal(p);if(!q||q.account!==p.account||!JSON.parse(q.projects).every(x=>p.projects.includes(x)))C.fail('not_found',404);return q;}
 outbox(p){C.role(p,'channel');return this.store.all("SELECT * FROM outbox WHERE account=? AND status='pending'",p.account).filter(x=>JSON.parse(x.projects).every(n=>p.projects.includes(n))).map(x=>({...x,payload:JSON.parse(x.payload)}));}
 claimOutbox(p,id){C.role(p,'channel');return this.store.tx(()=>{const q=this.store.one('SELECT * FROM outbox WHERE id=?',C.id(id));this.reportScope(p,q);if(q.status!=='pending')return null;this.store.run("UPDATE outbox SET status='sending' WHERE id=?",id);return {...q,status:'sending',payload:JSON.parse(q.payload)};});}
 ackOutbox(p,id,status){C.role(p,'channel');if(!['sent','unknown'].includes(status))C.fail('invalid_ack');return this.store.tx(()=>{const q=this.store.one('SELECT * FROM outbox WHERE id=?',C.id(id));this.reportScope(p,q);if(q.status===status)return {id,status};if(q.status!=='sending')C.fail('ack_conflict',409);this.store.run('UPDATE outbox SET status=? WHERE id=?',status,id);return {id,status};});}
}
module.exports={Service};
