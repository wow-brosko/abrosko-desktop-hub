'use strict';
const fs=require('node:fs'),path=require('node:path');
function safeTransport(error){const q=error?.telegram_transport;if(!q||!['connect','request','acknowledgement'].includes(q.stage)||!Number.isInteger(q.attempts)||q.attempts<1||q.attempts>2)return null;const allowed=['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT','ECONNRESET','ETIMEDOUT','UND_ERR_SOCKET','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','TIMEOUT','ABORTED','UNKNOWN','UNREADABLE_RESPONSE'];const code=allowed.includes(q.code)?q.code:'UNKNOWN';return {code,stage:q.stage,attempts:q.attempts,definitely_unsent:q.stage==='connect'&&q.definitely_unsent===true&&['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT'].includes(code)}}
function classify(error){
 const transport=safeTransport(error);if(transport)return transport.definitely_unsent?'telegram_connect_not_sent':'telegram_'+transport.stage+'_unknown';
 const message=String(error?.message||'');
 const match=message.match(/^Telegram API rejected [A-Za-z]+ \(code (\d{3})\)$/);
 return match?'telegram_'+match[1]:message==='Telegram connection unavailable'?'telegram_transport_unknown':'delivery_internal_unknown';
}
function record(dir,{event_seq,outbox_id,error}){
 const transport=safeTransport(error);
 const receipt={at:new Date().toISOString(),event_seq,outbox_id,code:classify(error),outcome:transport?.definitely_unsent?'not_sent':'unknown',replayed:false,...(transport?{transport}:{})};
 console.error('BOT_DELIVERY_UNKNOWN event_seq='+event_seq+' code='+receipt.code);
 try{const folder=path.join(dir,'delivery-errors');fs.mkdirSync(folder,{recursive:true,mode:0o700});fs.writeFileSync(path.join(folder,String(event_seq)+'.json'),JSON.stringify(receipt)+'\n',{mode:0o600});}catch(_){console.error('BOT_DELIVERY_RECEIPT_UNAVAILABLE event_seq='+event_seq);}
 return receipt;
}
module.exports={classify,record};
