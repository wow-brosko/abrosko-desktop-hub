'use strict';
// Only event category and source timestamp leave the PC, never tool arguments.
function activitySignal(event){
 if(!Number.isFinite(Date.parse(event?.timestamp)))return null;
 const p=event.payload;
 if(event.type==='event_msg'){
  if(p?.type==='task_started')return 'working';
  if(p?.type==='task_complete')return 'finished';
  if(p?.type==='turn_aborted')return 'stopped';
 }
 if(event.type==='response_item'&&['function_call','custom_tool_call'].includes(p?.type))return /(^|\.)request_user_input_async$/.test(p.name||'')?'waiting':'working';
 return null;
}
// A standalone app UI directive is not an assistant message for Telegram.
function isAppControl(text){return typeof text==='string'&&/^::browser-complete\{title="[^"\r\n]*"\}$/.test(text.trim());}
module.exports={activitySignal,isAppControl};
