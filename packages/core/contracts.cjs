'use strict';
const crypto=require('node:crypto');
class HubError extends Error{constructor(code,status=422){super(code);this.code=code;this.status=status;}}
function fail(code,status){throw new HubError(code,status);}
function id(x){if(typeof x!=='string'||!x.length||x.length>128||!/^[-A-Za-z0-9_.:]+$/.test(x))fail('invalid_id');return x;}
function text(x,max=12000){if(typeof x!=='string'||!x.trim()||x.length>max)fail('invalid_text');if(/(?:github_pat_|ghp_|sk-ant-|sk-)[A-Za-z0-9_-]{12,}|Bearer\s+\S{16,}|\b\d{7,}:[A-Za-z0-9_-]{25,}/.test(x))fail('credential_like_text');return x;}
function object(x,keys){if(!x||Array.isArray(x)||typeof x!=='object'||Object.keys(x).some(k=>!keys.includes(k)))fail('invalid_fields');return x;}
function principal(p){if(!p||!['owner','connector','channel','report_worker'].includes(p.role)||!Array.isArray(p.projects)||!p.projects.length)fail('invalid_principal',401);id(p.account);p.projects.forEach(id);if(p.role==='connector')id(p.connector);return p;}
function scope(p,chat){principal(p);if(!chat||chat.account!==p.account||!p.projects.includes(chat.project))fail('not_found',404);return chat;}
function role(p,r){principal(p);if(p.role!==r)fail('forbidden',403);}
function digest(x){function sorted(v){if(Array.isArray(v))return v.map(sorted);if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])) ;return v;}return crypto.createHash('sha256').update(JSON.stringify(sorted(x))).digest('hex');}
const EVENTS=['public_message','chat_deleted','chat_archived','chat_restored','connector_offline','connector_online'];
function event(e){object(e,['event_id','chat_id','source_seq','kind','phase','text']);id(e.event_id);id(e.chat_id);if(!Number.isSafeInteger(e.source_seq)||e.source_seq<1||!EVENTS.includes(e.kind))fail('invalid_event');if(e.kind==='public_message'){if(!['commentary','final','delta'].includes(e.phase))fail('nonpublic_phase');text(e.text);}else if(e.text!==undefined||e.phase!==undefined)fail('lifecycle_payload');return e;}
module.exports={HubError,fail,id,text,object,principal,scope,role,digest,event};
