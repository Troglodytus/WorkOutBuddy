import { createClient } from "npm:@supabase/supabase-js@2.95.0";
import { Decoder, Stream } from "npm:@garmin/fitsdk@21.218.0";
import { appleModel, fitModel, buildActivity } from "./model.js";
import { normalizeWellness } from "./wellness.js";

const MAX_BYTES=12*1024*1024;
const MAX_WORKOUTS=20;
const headers={
  "Access-Control-Allow-Origin":"*",
  "Access-Control-Allow-Headers":"authorization, apikey, x-client-info, content-type, x-workoutbuddy-token, x-workoutbuddy-provider, x-workoutbuddy-external-id, x-workoutbuddy-name, x-workoutbuddy-cron",
  "Access-Control-Allow-Methods":"POST, OPTIONS",
  "Content-Type":"application/json","Cache-Control":"no-store"
};
function json(value,status=200){return new Response(JSON.stringify(value),{status,headers});}
class HttpError extends Error{status:number;constructor(message:string,status=400){super(message);this.status=status;}}
function requireOk(result:any,message:string){if(result.error)throw new HttpError(message,503);return result.data;}
function keyDictionary(name:string){try{return JSON.parse(Deno.env.get(name)||"{}");}catch{return {};}}
const url=Deno.env.get("SUPABASE_URL")||"";
const secret=keyDictionary("SUPABASE_SECRET_KEYS").default||Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||"";
const admin=createClient(url,secret,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
const table="workout_sync_connections";
const dateStr=(d:Date)=>d.toISOString().slice(0,10);
function sinceDate(raw:any){
  const fallback=dateStr(new Date(Date.now()-60*86400000));
  if(!raw)return fallback;
  if(typeof raw!=="string"||!/^\d{4}-\d\d-\d\d$/.test(raw))throw new HttpError("Invalid history start date.");
  const t=Date.parse(raw+"T00:00:00Z");
  if(!Number.isFinite(t)||dateStr(new Date(t))!==raw||t>Date.now()||t<Date.UTC(2000,0,1))throw new HttpError("History start date is outside the supported range.");
  return raw;
}
function randomToken(){return Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");}
async function digest(value:string|Uint8Array){
  const bytes=typeof value==="string"?new TextEncoder().encode(value):value;
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
}
async function readBytes(req:Request,max=MAX_BYTES){
  const len=Number(req.headers.get("content-length")||0);
  if(len>max)throw new HttpError("Payload too large. Send smaller batches.",413);
  if(!req.body)throw new HttpError("Missing request body.");
  const reader=req.body.getReader(),chunks:Uint8Array[]=[];let total=0;
  try{
    while(true){
      const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;
      if(total>max){await reader.cancel();throw new HttpError("Payload too large. Send smaller batches.",413);}
      chunks.push(value);
    }
  }finally{reader.releaseLock();}
  const out=new Uint8Array(total);let offset=0;
  for(const c of chunks){out.set(c,offset);offset+=c.byteLength;}
  return out;
}
function parseJson(bytes:Uint8Array){try{return JSON.parse(new TextDecoder().decode(bytes));}catch{throw new HttpError("Invalid JSON.");}}
async function boundedResponse(res:Response){
  if(!res.ok)throw new HttpError("Provider returned HTTP "+res.status+".",res.status===429?429:502);
  const bytes=await readBytes(res as unknown as Request);
  if(bytes[0]!==31||bytes[1]!==139)return bytes;
  const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await readBytes(new Response(stream) as unknown as Request);
}
async function getOwner(req:Request){
  const bearer=req.headers.get("Authorization")?.replace(/^Bearer\s+/i,"")||"";
  if(!bearer)throw new HttpError("Sign in first.",401);
  const {data,error}=await admin.auth.getUser(bearer);
  if(error||!data?.user?.id)throw new HttpError("Invalid session.",401);
  return data.user.id;
}
async function personalAllowed(owner:string){
  const row=requireOk(await admin.from("workout_sync_personal_owners").select("user_id").eq("user_id",owner).maybeSingle(),"Could not check connection permissions.");
  return !!row;
}
async function profileZones(owner:string){
  const p=requireOk(await admin.from("profiles").select("hr_zones").eq("user_id",owner).maybeSingle(),"Could not load training zones.");
  return p?.hr_zones||{};
}
async function connection(owner:string,provider:string){
  return requireOk(await admin.from(table).select("*").eq("user_id",owner).eq("provider",provider).maybeSingle(),"Could not load connection.");
}
async function receipt(owner:string,provider:string,external:string){
  return requireOk(await admin.from("workout_sync_receipts").select("activity_id").eq("user_id",owner).eq("provider",provider).eq("external_id",external).maybeSingle(),"Could not check duplicate.");
}
function validateExternal(raw:any){
  if(typeof raw!=="string"||!raw.trim()||raw.length>200||/[\r\n]/.test(raw))throw new HttpError("Missing or invalid external workout ID.");
  return raw.trim();
}
function decodeFit(bytes:Uint8Array,name:string){
  try{
    const buffer=bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
    const stream=Stream.fromArrayBuffer(buffer);
    if(!Decoder.isFIT(stream))throw Error("Not FIT");
    const decoder=new Decoder(stream);
    if(!decoder.checkIntegrity())throw Error("FIT integrity error");
    const {messages}=decoder.read({convertDateTimesToDates:true,applyScaleAndOffset:true,
      convertTypesToStrings:true,expandSubFields:true,expandComponents:true,mergeHeartRates:true});
    return fitModel(messages,name);
  }catch{throw new HttpError("The FIT file could not be decoded or failed its integrity check.",422);}
}
async function ingest(owner:string,provider:string,external:string,model:any,bytes:Uint8Array|null,format:string,zones:any,expectedTokenHash?:string){
  const existing=await receipt(owner,provider,external);
  if(existing)return {status:"duplicate",activity_id:existing.activity_id};
  // Refuse to continue after an upload token has been revoked/rotated.
  const current=await connection(owner,provider);
  if(!current?.enabled||(expectedTokenHash&&current.token_hash!==expectedTokenHash))throw new HttpError("Connection has been disconnected or changed.",403);
  let hash:string|null=null,path:string|null=null,uploaded=false;
  if(bytes&&format==="fit"){
    hash=await digest(bytes);
    // Private storage path has only server-generated data, never user input.
    path=owner+"/sync/"+provider+"/"+hash+".fit";
    const up=await admin.storage.from("workout-files").upload(path,bytes,{upsert:false,contentType:"application/octet-stream"});
    if(up.error){
      // A repeated download can already exist. Check the original path before continuing.
      const duplicate=/already exists|duplicate/i.test(String(up.error.message||""));
      if(!duplicate)throw new HttpError("Original FIT file could not be saved.",503);
    }else uploaded=true;
  }
  try{
    const {activity,stream}=buildActivity(model,zones,hash,path);
    if(!Number.isFinite(activity.duration_s)||!Number.isFinite(Date.parse(activity.start_time)))throw new HttpError("Invalid workout summary.",422);
    const result=requireOk(await admin.rpc("workout_sync_import",{p_user:owner,p_provider:provider,p_external:external,p_activity:activity,p_stream:stream}),"Workout import failed.");
    // Keep uploaded original files for audit/recovery, including duplicates. Never
    // delete an object that might already be referenced by a concurrent import.
    return result;
  }catch(error){
    // Retaining a newly uploaded private FIT on a failed DB write is intentional;
    // a later retry can reuse it without losing source data.
    throw error;
  }
}
async function setStatus(owner:string,provider:string,result:any,error:string|null){
  await admin.from(table).update({last_sync_at:new Date().toISOString(),last_result:result,last_error:error}).eq("user_id",owner).eq("provider",provider);
}
function tally(items:any[]){return {imported:items.filter(x=>x.status==="imported").length,duplicates:items.filter(x=>x.status==="duplicate").length,enriched:items.filter(x=>x.enriched===true).length,failed:items.filter(x=>x.status==="failed").length};}
async function upload(req:Request,token:string){
  if(!/^wb_[a-f0-9]{64}$/.test(token))throw new HttpError("Invalid upload token.",401);
  const tokenHash=await digest(token);
  const c=requireOk(await admin.from(table).select("user_id,provider,enabled").eq("token_hash",tokenHash).eq("enabled",true).eq("mode","push").maybeSingle(),"Could not authenticate upload.");
  if(!c||!["apple","garmin"].includes(c.provider))throw new HttpError("Invalid or revoked upload token.",401);
  const owner=c.user_id,provider=c.provider,zones=await profileZones(owner);
  const bytes=await readBytes(req),type=(req.headers.get("content-type")||"").toLowerCase();
  const results:any[]=[];
  if(provider==="apple"){
    if(!type.includes("json"))throw new HttpError("Apple Health uploads must be JSON.",415);
    const body=parseJson(bytes),workouts=body?.data?.workouts??body?.workouts;
    if(!Array.isArray(workouts)||workouts.length>MAX_WORKOUTS)throw new HttpError("Expected data.workouts array (maximum 20 per request).",400);
    for(const workout of workouts){
      try{
        const id=validateExternal(workout?.id);
        const duplicate=await receipt(owner,provider,id);
        if(duplicate){results.push({id,status:"duplicate"});continue;}
        const model=appleModel(workout);
        const res=await ingest(owner,provider,id,model,null,"json",zones,tokenHash);
        results.push({id,status:res.status,enriched:res.enriched===true,added_fields:res.added_fields||[]});
      }catch{results.push({id:typeof workout?.id==="string"?workout.id.slice(0,200):null,status:"failed",error:"Workout could not be imported."});}
    }
  }else{
    if(!type.includes("octet-stream")&&!type.includes("application/fit"))throw new HttpError("Garmin relay uploads must be FIT files.",415);
    const id=validateExternal(req.headers.get("x-workoutbuddy-external-id"));
    const duplicate=await receipt(owner,provider,id);
    if(duplicate)results.push({id,status:"duplicate"});
    else{
      const model=decodeFit(bytes,(req.headers.get("x-workoutbuddy-name")||"Garmin workout").slice(0,200));
      const res=await ingest(owner,provider,id,model,bytes,"fit",zones,tokenHash);
      results.push({id,status:res.status,enriched:res.enriched===true,added_fields:res.added_fields||[]});
    }
  }
  const counts=tally(results);
  await setStatus(owner,provider,counts,counts.failed?"Some workouts could not be imported; retry failed items.":null);
  return json({ok:counts.failed===0,...counts,results},counts.failed?422:200);
}
const ICU="https://intervals.icu/api/v1";
async function icuFetch(path:string,key:string){
  // Fixed HTTPS host and encoded identifiers; no arbitrary URLs or redirects.
  const res=await fetch(ICU+path,{headers:{Authorization:"Basic "+btoa("API_KEY:"+key),Accept:"*/*"},redirect:"error",signal:AbortSignal.timeout(20000)});
  return res;
}
async function listIntervals(key:string,oldest:string,newest:string){
  const r=await icuFetch("/athlete/0/activities?oldest="+encodeURIComponent(oldest)+"&newest="+encodeURIComponent(newest),key);
  if(!r.ok)throw new HttpError("Intervals.icu returned HTTP "+r.status+".",r.status===429?429:502);
  const arr=parseJson(await readBytes(r as unknown as Request,4*1024*1024));
  if(!Array.isArray(arr))throw new HttpError("Unexpected Intervals activity response.",502);
  return arr;
}
function allowedIntervalsActivity(a:any){
  // Do not export provider-restricted or placeholder activities. This personal
  // route is designed for native HealthFit/Apple uploads, not Strava/Garmin data.
  const source=String(a?.source||"").toLowerCase();
  if(!source||/strava|garmin/.test(source))return false;
  return typeof a?.id==="string"&&/^[A-Za-z0-9_-]{1,120}$/.test(a.id)&&!!a.file_type;
}
async function syncIntervalsWellness(owner:string,key:string,c:any){
  const p=requireOk(await admin.from("profiles").select("wellness_sync_enabled,wellness_timezone").eq("user_id",owner).maybeSingle(),"Could not load wellness settings.");
  if(!p?.wellness_sync_enabled)return {disabled:true,days_changed:0,workouts_contextualized:0,profile_updated:false};
  const now=Date.now();
  // Up to one year, including a lead-in before the requested workout history.
  const oldest=dateStr(new Date(Math.max(now-364*86400000,Date.parse(c.since_date+"T00:00:00Z")-90*86400000)));
  let newest=dateStr(new Date(now));
  try{
    newest=new Intl.DateTimeFormat("en-CA",{timeZone:p.wellness_timezone||"UTC",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(now));
    if(!/^\d{4}-\d\d-\d\d$/.test(newest))newest=dateStr(new Date(now));
  }catch{}
  const response=await icuFetch("/athlete/0/wellness?oldest="+encodeURIComponent(oldest)+"&newest="+encodeURIComponent(newest),key);
  if(!response.ok)throw new HttpError("Wellness API returned HTTP "+response.status+".",response.status===429?429:502);
  const records=normalizeWellness(parseJson(await readBytes(response as unknown as Request,4*1024*1024)),oldest,newest);
  const result=requireOk(await admin.rpc("workout_sync_wellness",{p_user:owner,p_rows:records}),"Wellness history could not be saved.");
  return {...result,days_available:records.length};
}
async function syncIntervals(owner:string){
  const c=await connection(owner,"intervals");
  if(!c?.enabled||c.mode!=="personal")throw new HttpError("Connect your personal Intervals account first.",409);
  if(!await personalAllowed(owner))throw new HttpError("Personal Intervals access is restricted to the project owner.",403);
  const now=new Date().toISOString(),lease=new Date(Date.now()+180000).toISOString();
  const locked=requireOk(await admin.from(table).update({lease_until:lease}).eq("user_id",owner).eq("provider","intervals").eq("enabled",true)
    .or("lease_until.is.null,lease_until.lt."+now).select("user_id").maybeSingle(),"Could not acquire synchronization lease.");
  if(!locked)return {busy:true,imported:0,duplicates:0,failed:0};
  const results:any[]=[];
  let skipped=0,more=false;
  let wellness:any={};
  try{
    const key=requireOk(await admin.rpc("workout_sync_interval_credential",{p_user:owner,p_action:"get"}),"Could not load Intervals credential.");
    if(typeof key!=="string"||!key)throw new HttpError("Intervals credential is unavailable.",409);
    try{wellness=await syncIntervalsWellness(owner,key,c);}
    catch(e){wellness={error:e instanceof HttpError?e.message:"Wellness sync failed."};}
    const zones=await profileZones(owner);
    // Scan the requested history in bounded date chunks. Existing receipts
    // make overlapping runs idempotent. Process a small batch per invocation.
    const first=Date.parse(c.since_date+"T00:00:00Z"),today=Date.now();
    const seen=new Set<string>();
    const deadline=Date.now()+100000;
    let attempts=0;
    for(let end=today;end>=first&&Date.now()<deadline;){
      const start=Math.max(first,end-29*86400000);
      const list=await listIntervals(key,dateStr(new Date(start)),dateStr(new Date(end)));
      const eligible=list.filter(allowedIntervalsActivity);
      skipped+=list.length-eligible.length;
      const received=new Set<string>();
      for(let offset=0;offset<eligible.length;offset+=60){
        const ids=eligible.slice(offset,offset+60).map(a=>a.id);
        const rows=requireOk(await admin.from("workout_sync_receipts").select("external_id").eq("user_id",owner).eq("provider","intervals").in("external_id",ids),"Could not check previous imports.");
        for(const row of rows)received.add(row.external_id);
      }
      for(const a of eligible){
        const id=String(a.id);if(seen.has(id))continue;seen.add(id);
        if(received.has(id))continue;
        if(attempts>=8||Date.now()>deadline){more=true;break;}
        attempts++;
        try{
          const data=await boundedResponse(await icuFetch("/activity/"+encodeURIComponent(id)+"/fit-file",key));
          const model=decodeFit(data,String(a.name||a.type||"Intervals workout"));
          const out=await ingest(owner,"intervals",id,model,data,"fit",zones);
          results.push({id,status:out.status,enriched:out.enriched===true,added_fields:out.added_fields||[]});
        }catch(e){
          results.push({id,status:"failed"});
          if(e instanceof HttpError&&e.status===429)throw e;
        }
      }
      if(more)break;
      end=start-86400000;
    }
    if(!wellness.error&&!wellness.disabled&&results.some(x=>x.status==="imported")){
      try{const ctx=requireOk(await admin.rpc("workout_sync_wellness",{p_user:owner,p_rows:[]}),"New workout wellness context could not be applied.");wellness.workouts_contextualized=(wellness.workouts_contextualized||0)+(ctx.workouts_contextualized||0);}
      catch(e){wellness.error="New workout context will be retried on the next sync.";}
    }
    const counts={...tally(results),skipped,more,wellness};
    await setStatus(owner,"intervals",counts,counts.failed?"Some activities could not be downloaded or decoded.":null);
    return counts;
  }catch(e){
    await setStatus(owner,"intervals",{...tally(results),skipped,more,wellness},e instanceof HttpError?e.message:"Intervals synchronization failed.");
    throw e;
  }finally{
    await admin.from(table).update({lease_until:null}).eq("user_id",owner).eq("provider","intervals").eq("lease_until",lease);
  }
}
async function manage(req:Request,body:any){
  const owner=await getOwner(req);
  if(body.action==="status"){
    const rows=requireOk(await admin.from(table).select("provider,mode,enabled,since_date,last_sync_at,last_error,last_result,lease_until").eq("user_id",owner),"Could not load connections.");
    return json({connections:rows,personalIntervalsAllowed:await personalAllowed(owner)});
  }
  const provider=String(body.provider||"");
  if(!["apple","garmin","intervals"].includes(provider))throw new HttpError("Unknown provider.");
  if(body.action==="create_upload_token"&&["apple","garmin"].includes(provider)){
    const raw="wb_"+randomToken(),hash=await digest(raw);
    requireOk(await admin.from(table).upsert({user_id:owner,provider,mode:"push",token_hash:hash,enabled:true,last_error:null},{onConflict:"user_id,provider"}),"Could not create upload token.");
    return json({token:raw,endpoint:url+"/functions/v1/workout-sync",provider});
  }
  if(body.action==="disconnect"){
    if(provider==="intervals")requireOk(await admin.rpc("workout_sync_interval_credential",{p_user:owner,p_action:"delete"}),"Could not disconnect Intervals.");
    else requireOk(await admin.from(table).delete().eq("user_id",owner).eq("provider",provider),"Could not disconnect upload.");
    return json({ok:true});
  }
  if(provider==="intervals"&&body.action==="connect"){
    if(!await personalAllowed(owner))throw new HttpError("Personal API-key connection is available only to the project owner; shared apps require OAuth.",403);
    const key=typeof body.apiKey==="string"?body.apiKey.trim():"";
    if(!/^[\x21-\x7e]{8,512}$/.test(key)||key.includes(":"))throw new HttpError("Enter a valid Intervals API key.");
    const since=sinceDate(body.sinceDate);
    await listIntervals(key,dateStr(new Date(Date.now()-86400000)),dateStr(new Date()));
    requireOk(await admin.rpc("workout_sync_interval_credential",{p_user:owner,p_action:"set",p_value:key,p_since:since}),"Could not save Intervals credential.");
    return json({ok:true});
  }
  if(provider==="intervals"&&body.action==="sync")return json(await syncIntervals(owner));
  throw new HttpError("Unknown synchronization action.");
}
Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers});
  if(req.method!=="POST")return json({error:"Method not allowed."},405);
  try{
    const cron=req.headers.get("x-workoutbuddy-cron");
    if(cron){
      if(!/^[a-f0-9]{64}$/.test(cron)||!requireOk(await admin.rpc("workout_sync_check_cron",{p_token:cron}),"Scheduler authentication unavailable."))throw new HttpError("Unauthorized scheduler.",401);
      const rows=requireOk(await admin.from(table).select("user_id").eq("provider","intervals").eq("mode","personal").eq("enabled",true).limit(3),"Could not load scheduled connections.");
      let processed=0;
      for(const row of rows){try{await syncIntervals(row.user_id);processed++;}catch{/* detailed status is stored privately */}}
      return json({ok:true,processed});
    }
    const custom=req.headers.get("x-workoutbuddy-token");
    const bearer=req.headers.get("Authorization")?.replace(/^Bearer\s+/i,"")||"";
    if(custom||bearer.startsWith("wb_"))return await upload(req,custom||bearer);
    // Management requests require a real Supabase JWT; never accept an owner ID from the caller.
    const body=parseJson(await readBytes(req,16*1024));
    return await manage(req,body);
  }catch(e){
    return json({error:e instanceof HttpError?e.message:"Workout synchronization is unavailable."},e instanceof HttpError?e.status:500);
  }
});
