import {createClient} from "npm:@supabase/supabase-js@2.95.0";
import {Decoder,Stream} from "npm:@garmin/fitsdk@21.218.0";
import {unzipSync} from "npm:fflate@0.8.2";
import {fitModel,buildActivity} from "./model.js";
const env=(k:string)=>Deno.env.get(k)||"";
const dict=(k:string)=>{try{return JSON.parse(env(k));}catch{return {};}};
const admin=createClient(env("SUPABASE_URL"),dict("SUPABASE_SECRET_KEYS").default||env("SUPABASE_SERVICE_ROLE_KEY"),{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
const table="garmin_personal_connections",BASE="https://personal.connectapi.garmin.com";
const headers={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, x-client-info, content-type, x-workoutbuddy-cron","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const json=(x:any,status=200)=>new Response(JSON.stringify(x),{status,headers});
const now=()=>new Date().toISOString(),day=(d:Date)=>d.toISOString().slice(0,10);
class Err extends Error{status:number;constructor(s:string,status=400){super(s);this.status=status;}}
function ok(r:any,msg="Garmin connection storage operation failed."){if(r.error)throw new Err(msg,503);return r.data;}
async function bytes(r:Request|Response,max:number){
 if(Number(r.headers.get("content-length")||0)>max||!r.body)throw new Err("Invalid or oversized response.",413);
 const reader=r.body.getReader(),chunks:Uint8Array[]=[];let total=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>max){await reader.cancel();throw new Err("Response too large.",413);}chunks.push(value);}}finally{reader.releaseLock();}
 const out=new Uint8Array(total);let off=0;for(const c of chunks){out.set(c,off);off+=c.length;}return out;
}
async function readJson(r:Request|Response,max=4*1024*1024){try{return JSON.parse(new TextDecoder().decode(await bytes(r,max)));}catch(e){if(e instanceof Err)throw e;throw new Err("Invalid JSON response.");}}
async function owner(req:Request){const token=req.headers.get("Authorization")?.replace(/^Bearer\s+/i,"")||"";if(!token)throw new Err("Sign in first.",401);const {data,error}=await admin.auth.getUser(token);if(error||!data?.user?.id)throw new Err("Invalid session.",401);return data.user.id;}
function validDate(v:any){if(typeof v!=="string"||!/^\d{4}-\d\d-\d\d$/.test(v)||!Number.isFinite(Date.parse(v))||day(new Date(v))!==v||v<"2000-01-01"||v>day(new Date()))throw new Err("Choose a valid history start date.");return v;}
async function garmin(path:string,auth:string,method="GET",accept="*/*"){
 const r=await fetch(BASE+path,{method,headers:{Authorization:auth,Accept:accept},redirect:"error",signal:AbortSignal.timeout(15000)});
 if(!r.ok)throw new Err(r.status===401||r.status===403?"Garmin rejected the credential or token. Check its validity in Garmin Connect.":"Garmin returned HTTP "+r.status+".",r.status===401||r.status===403?401:r.status===429?429:502);
 return r;
}
async function token(key:string){
 const r=await garmin("/personalapitoken-service/personal-api/personal-api-key/token","ApiKey "+key,"POST");
 const t=new TextDecoder().decode(await bytes(r,16384)).trim();
 if(!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t))throw new Err("Garmin did not return a valid access token.",502);
 return t;
}
async function list(t:string,from:string,to:string,offset:number,limit:number){
 const params=new URLSearchParams({start:String(offset),limit:String(limit),startDate:from,endDate:to});
 const raw=await readJson(await garmin("/activitylist-service/activities/search/activities?"+params,"Bearer "+t));
 if(!Array.isArray(raw))throw new Err("Unexpected Garmin activity list.",502);
 return raw;
}
function fitFiles(raw:Uint8Array){
 if(raw.length>=12&&String.fromCharCode(...raw.subarray(8,12))===".FIT")return [raw];
 let total=0,n=0;
 const zip=unzipSync(raw,{filter:f=>{
  if(!f.name.toLowerCase().endsWith(".fit"))return false;
  n++;total+=f.originalSize;
  if(n>8||total>16*1024*1024||f.originalSize<12)throw new Err("Garmin FIT archive exceeds supported limits.",413);
  return true;
 }});
 const files=Object.keys(zip).sort().map(k=>zip[k]);
 if(!files.length)throw new Err("Garmin archive contains no FIT recording.",422);
 return files;
}
function decode(b:Uint8Array,name:string){
 const stream=Stream.fromArrayBuffer(b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength));
 if(!Decoder.isFIT(stream))throw new Err("Invalid FIT recording.",422);
 const d=new Decoder(stream);if(!d.checkIntegrity())throw new Err("FIT integrity check failed.",422);
 const {messages}=d.read({convertDateTimesToDates:true,applyScaleAndOffset:true,convertTypesToStrings:true,expandSubFields:true,expandComponents:true,mergeHeartRates:true});
 return fitModel(messages,name);
}
async function digest(b:Uint8Array){return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",b)),x=>x.toString(16).padStart(2,"0")).join("");}
async function status(uid:string){return {connection:ok(await admin.from(table).select("since_date,auto_sync,last_sync_at,last_error,last_result,lease_until,next_sync_at").eq("user_id",uid).maybeSingle())};}
async function connect(uid:string,body:any){
 if(body.consent!==true)throw new Err("Confirm your own-key authorization and server-side storage.");
 const k=typeof body.apiKey==="string"?body.apiKey.trim():"";
 if(!/^[\x21-\x7e]{8,2048}$/.test(k))throw new Err("Enter a valid Garmin Personal API key.");
 const since=validDate(body.sinceDate),t=await token(k);
 // Verify data access before saving a credential. Never send provider responses to the browser.
 await list(t,since,day(new Date()),0,1);
 ok(await admin.rpc("garmin_personal_secret",{p_user:uid,p_action:"set",p_key:k,p_since:since,p_auto:body.autoSync!==false}),"Could not save the key. It may already be connected or synchronization may be busy.");
 return {ok:true};
}
async function sync(uid:string,reset=false){
 const lease=new Date(Date.now()+180000).toISOString();
 const c=ok(await admin.from(table).update({lease_until:lease}).eq("user_id",uid).or("lease_until.is.null,lease_until.lt."+now()).select("*").maybeSingle());
 if(!c)return {busy:true};
 const counts={imported:0,matched:0,enriched:0,failed:0,more:false};
 let lastError:string|null=null,offset=reset?0:c.scan_offset,completed=false;
 try{
  const k=ok(await admin.rpc("garmin_personal_secret",{p_user:uid,p_action:"get"}));
  if(!k)throw new Err("No Garmin key is connected.",409);
  const t=await token(k),today=day(new Date()),recent=day(new Date(Date.now()-7*86400000));
  const zones=ok(await admin.from("profiles").select("hr_zones").eq("user_id",uid).maybeSingle())?.hr_zones||{};
  const seen=new Set<string>(),deadline=Date.now()+65000;
  async function process(a:any){
   const id=String(a?.activityId??"");
   if(!/^[1-9][0-9]{0,29}$/.test(id)||seen.has(id))return true;
   seen.add(id);
   const name=String(a.activityName||"Garmin workout").slice(0,200);
   try{
    const receipt=ok(await admin.from("workout_sync_receipts").select("activity_id").eq("user_id",uid).eq("provider","garmin").eq("external_id",id).maybeSingle());
    if(receipt){counts.matched++;return true;}
    const raw=await bytes(await garmin("/download-service/files/activity/"+id,"Bearer "+t,"GET","application/zip, application/x-zip-compressed, application/octet-stream"),12*1024*1024);
    const files=fitFiles(raw);
    for(let i=0;i<files.length;i++){
     const file=files[i],external=files.length===1?id:id+":fit:"+(i+1);
     if(files.length>1&&ok(await admin.from("workout_sync_receipts").select("activity_id").eq("user_id",uid).eq("provider","garmin").eq("external_id",external).maybeSingle())){counts.matched++;continue;}
     const model=decode(file,name),sha=await digest(file),path=uid+"/sync/garmin/"+sha+".fit";
     const stored=await admin.storage.from("workout-files").upload(path,file,{upsert:false,contentType:"application/octet-stream"});
     if(stored.error&&!/already exists|duplicate/i.test(String(stored.error.message)))throw new Err("Could not save original FIT file.",503);
     const {activity,stream}=buildActivity(model,zones,sha,path);
     const out=ok(await admin.rpc("garmin_personal_import",{p_user:uid,p_secret:c.secret_id,p_external:external,p_activity:activity,p_stream:stream}),"Workout import failed.");
     if(out.status==="imported")counts.imported++;else counts.matched++;
     if(out.enriched)counts.enriched++;
    }
    return true;
   }catch(e){counts.failed++;lastError=e instanceof Err?e.message:"Garmin FIT decoding/import failed.";if(e instanceof Err&&(e.status===401||e.status===429))throw e;return true;}
  }
  // Prioritize newly recorded workouts even while a long backfill is running.
  const latest=await list(t,c.since_date>recent?c.since_date:recent,today,0,3);
  for(const a of latest){if(Date.now()>deadline)break;await process(a);}
  const rows=await list(t,c.since_date,today,offset,5);
  let consumed=0;
  for(const a of rows){if(Date.now()>deadline)break;await process(a);consumed++;}
  offset+=consumed;
  completed=consumed===rows.length&&rows.length<5;
  counts.more=!completed;
  if(completed)offset=0;
  await admin.from(table).update({scan_offset:offset,last_sync_at:now(),last_result:counts,last_error:lastError,next_sync_at:new Date(Date.now()+(counts.more?5:30)*60000).toISOString()}).eq("user_id",uid).eq("lease_until",lease);
  return counts;
 }catch(e){
  await admin.from(table).update({last_sync_at:now(),last_result:counts,last_error:e instanceof Err?e.message:"Garmin synchronization failed.",next_sync_at:new Date(Date.now()+(e instanceof Err&&e.status===401?360:30)*60000).toISOString()}).eq("user_id",uid).eq("lease_until",lease);
  throw e;
 }finally{await admin.from(table).update({lease_until:null}).eq("user_id",uid).eq("lease_until",lease);}
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response(null,{status:204,headers});
 if(req.method!=="POST")return json({error:"Method not allowed."},405);
 try{
  const cron=req.headers.get("x-workoutbuddy-cron");
  if(cron){
   if(!/^[a-f0-9]{64}$/.test(cron)||!ok(await admin.rpc("workout_sync_check_cron",{p_token:cron})))throw new Err("Unauthorized scheduler.",401);
   const rows=ok(await admin.from(table).select("user_id").eq("auto_sync",true).lte("next_sync_at",now()).or("lease_until.is.null,lease_until.lt."+now()).order("next_sync_at").limit(1));
   for(const row of rows){try{await sync(row.user_id);}catch{/* sanitized status persisted */}}
   return json({processed:rows.length});
  }
  const uid=await owner(req),body=await readJson(req,16384);
  if(body.action==="status")return json(await status(uid));
  if(body.action==="connect")return json(await connect(uid,body));
  if(body.action==="sync")return json(await sync(uid,body.restart===true));
  if(body.action==="disconnect"){ok(await admin.rpc("garmin_personal_secret",{p_user:uid,p_action:"delete"}),"Sync is busy; retry disconnect shortly.");return json({ok:true});}
  if(body.action==="auto"){if(typeof body.enabled!=="boolean")throw new Err("Invalid preference.");ok(await admin.from(table).update({auto_sync:body.enabled,next_sync_at:now()}).eq("user_id",uid));return json({ok:true});}
  throw new Err("Unknown Garmin action.");
 }catch(e){return json({error:e instanceof Err?e.message:"Garmin Personal API service unavailable."},e instanceof Err?e.status:500);}
});
