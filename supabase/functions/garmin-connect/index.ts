import {createClient} from "npm:@supabase/supabase-js@2.95.0";
import {Decoder,Stream} from "npm:@garmin/fitsdk@21.218.0";
import {AUTHORIZE,TOKEN,API,random,hash,shaHex,keyFromHex,seal,unseal,normalizePing,activityUrl,tokenRecord,permissionList} from "./oauth.js";
import {fitModel,buildActivity} from "./model.js";

const env=(k:string)=>Deno.env.get(k)||"";
const dict=(k:string)=>{try{return JSON.parse(env(k));}catch{return {}; }};
const admin=createClient(env("SUPABASE_URL"),dict("SUPABASE_SECRET_KEYS").default||env("SUPABASE_SERVICE_ROLE_KEY"),{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}});
const accounts="garmin_oauth_accounts",states="garmin_oauth_states",queue="garmin_oauth_queue",guard="garmin_oauth_ai_guard";
const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, x-client-info, content-type, x-workoutbuddy-cron","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"};
const json=(data:any,status=200)=>new Response(JSON.stringify(data),{status,headers:cors});
const now=()=>new Date().toISOString();
class Err extends Error{status:number;constructor(s:string,status=400){super(s);this.status=status;}}
function ok(r:any){if(r.error)throw new Err("Garmin storage operation failed.",503);return r.data;}
function httpsUrl(s:string){try{const u=new URL(s);return u.protocol==="https:"&&!u.username&&!u.password&&!u.hash?u:null;}catch{return null;}}
function configReady(){
 const r=httpsUrl(env("GARMIN_REDIRECT_URI")),p=httpsUrl(env("GARMIN_PRIVACY_URL"));
 return env("GARMIN_OAUTH_ENABLED")==="true"&&!!env("GARMIN_CLIENT_ID")&&!!env("GARMIN_CLIENT_SECRET")&&
 /^[0-9a-f]{64}$/i.test(env("GARMIN_TOKEN_ENCRYPTION_KEY"))&&/^[A-Za-z0-9_-]{43,128}$/.test(env("GARMIN_WEBHOOK_SECRET"))&&
 !!r&&r.pathname.endsWith("/garmin-callback.html")&&!r.search&&!!p;
}
const encryption=()=>keyFromHex(env("GARMIN_TOKEN_ENCRYPTION_KEY"));
const aiApproved=()=>env("GARMIN_AI_PROCESSING_APPROVED")==="true";
async function bodyBytes(req:Request|Response,max:number){
 if(Number(req.headers.get("content-length")||0)>max||!req.body)throw new Err("Invalid or oversized request.",413);
 const reader=req.body.getReader(),chunks:Uint8Array[]=[];let total=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>max){await reader.cancel();throw new Err("Payload too large.",413);}chunks.push(value);}}finally{reader.releaseLock();}
 const out=new Uint8Array(total);let offset=0;for(const c of chunks){out.set(c,offset);offset+=c.length;}return out;
}
async function bodyJson(req:Request|Response,max=131072){try{return JSON.parse(new TextDecoder().decode(await bodyBytes(req,max)));}catch(e){if(e instanceof Err)throw e;throw new Err("Invalid JSON.");}}
async function owner(req:Request){
 const token=req.headers.get("Authorization")?.replace(/^Bearer\s+/i,"")||"";
 if(!token)throw new Err("Sign in first.",401);
 const {data,error}=await admin.auth.getUser(token);
 if(error||!data?.user?.id)throw new Err("Invalid session.",401);
 return data.user.id;
}
async function account(uid:string){return ok(await admin.from(accounts).select("*").eq("user_id",uid).maybeSingle());}
async function exchange(params:Record<string,string>){
 const body=new URLSearchParams({...params,client_id:env("GARMIN_CLIENT_ID"),client_secret:env("GARMIN_CLIENT_SECRET")});
 const r=await fetch(TOKEN,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body,redirect:"error",signal:AbortSignal.timeout(15000)});
 if(!r.ok)throw new Err("Garmin token exchange failed (HTTP "+r.status+"). Reconnect if necessary.",r.status===429?429:502);
 return tokenRecord(await bodyJson(r,32768));
}
async function garminGet(path:string,token:string,method="GET"){
 const r=await fetch(API+path,{method,headers:{Authorization:"Bearer "+token,Accept:"application/json"},redirect:"error",signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw new Err("Garmin API returned HTTP "+r.status+".",r.status===429?429:502);
 return method==="DELETE"?null:await bodyJson(r,65536);
}
async function permissions(token:string){return permissionList(await garminGet("/user/permissions",token));}
async function status(uid:string){
 const c=await account(uid),g=ok(await admin.from(guard).select("has_data,consent").eq("user_id",uid).maybeSingle());
 const count=await admin.from(queue).select("id",{count:"exact",head:true}).eq("user_id",uid);
 if(count.error)throw new Err("Could not read delivery queue.",503);
 return {available:configReady(),privacy_url:configReady()?env("GARMIN_PRIVACY_URL"):null,ai_approved:aiApproved(),ai_consent:!!g?.consent,has_data:!!g?.has_data,
  connection:c?{enabled:c.enabled,permissions:c.permissions,last_sync_at:c.last_sync_at,last_error:c.last_error,pending:count.count||0}:null};
}
async function start(uid:string,consent:boolean){
 if(!configReady())throw new Err("Garmin developer access has not been configured by the administrator.",503);
 if(consent!==true)throw new Err("Review the privacy notice and consent to workout import first.");
 if((await account(uid))?.enabled)throw new Err("Disconnect your current Garmin account first.",409);
 const state=random(),verifier=random(),key=await encryption();
 ok(await admin.from(states).delete().eq("user_id",uid));
 ok(await admin.from(states).insert({state_hash:await hash(state),user_id:uid,verifier_cipher:await seal(key,{verifier},"state:"+uid+":"+state),expires_at:new Date(Date.now()+10*60000).toISOString()}));
 const url=new URL(AUTHORIZE);
 url.search=new URLSearchParams({response_type:"code",client_id:env("GARMIN_CLIENT_ID"),redirect_uri:env("GARMIN_REDIRECT_URI"),state,code_challenge:await hash(verifier),code_challenge_method:"S256"}).toString();
 return {authorization_url:url.href};
}
async function finish(uid:string,body:any){
 if(!configReady())throw new Err("Garmin integration is not configured.",503);
 if(typeof body.state!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(body.state)||typeof body.code!=="string"||!body.code||body.code.length>2048)throw new Err("Invalid authorization response.");
 // DELETE ... RETURNING consumes state exactly once, scoped to the logged-in owner.
 const pending=ok(await admin.from(states).delete().eq("state_hash",await hash(body.state)).eq("user_id",uid).gt("expires_at",now()).select("verifier_cipher").maybeSingle());
 if(!pending)throw new Err("Authorization expired or belongs to another account. Start again.",403);
 const key=await encryption(),{verifier}=await unseal(key,pending.verifier_cipher,"state:"+uid+":"+body.state);
 const tokens=await exchange({grant_type:"authorization_code",code:body.code,code_verifier:verifier,redirect_uri:env("GARMIN_REDIRECT_URI")});
 const id=(await garminGet("/user/id",tokens.access))?.userId;
 if(typeof id!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw new Err("Garmin did not return a valid account ID.",502);
 const perms=await permissions(tokens.access);
 if(!perms.includes("ACTIVITY_EXPORT"))throw new Err("Garmin activity export permission was not granted.",403);
 const old=await account(uid);
 if(old&&old.garmin_user_id!==id)throw new Err("Disconnect the previous Garmin account before linking a different one.",409);
 const other=ok(await admin.from(accounts).select("user_id").eq("garmin_user_id",id).maybeSingle());
 if(other&&other.user_id!==uid)throw new Err("This Garmin account is already linked to another WorkoutBuddy account.",409);
 const cipher=await seal(key,tokens,"tokens:"+uid+":"+id);
 // Existing disabled connection can only be renewed if the same Garmin identity.
 if(old){
   if(old.enabled||old.lease_until&&Date.parse(old.lease_until)>Date.now())throw new Err("Garmin connection is already active or busy.",409);
   const changed=ok(await admin.from(accounts).update({tokens_cipher:cipher,permissions:perms,enabled:true,import_consented_at:now(),lease_until:null,last_error:null}).eq("user_id",uid).eq("garmin_user_id",id).eq("enabled",false).select("user_id").maybeSingle());
   if(!changed)throw new Err("Connection changed; retry authorization.",409);
 }else ok(await admin.from(accounts).insert({user_id:uid,garmin_user_id:id,tokens_cipher:cipher,permissions:perms,enabled:true}));
 return {ok:true};
}
async function lock(uid:string,enabledOnly=true){
 const lease=new Date(Date.now()+180000).toISOString();
 let q=admin.from(accounts).update({lease_until:lease}).eq("user_id",uid).or("lease_until.is.null,lease_until.lt."+now());
 if(enabledOnly)q=q.eq("enabled",true);
 const row=ok(await q.select("*").maybeSingle());
 return row?{row,lease}:null;
}
async function release(uid:string,lease:string){
 await admin.from(accounts).update({lease_until:null}).eq("user_id",uid).eq("lease_until",lease);
}
async function access(row:any,lease:string){
 const key=await encryption(),aad="tokens:"+row.user_id+":"+row.garmin_user_id;
 let t=await unseal(key,row.tokens_cipher,aad);
 if(t.expires>Date.now()+600000)return t.access;
 if(t.refreshExpires&&t.refreshExpires<=Date.now())throw new Err("Garmin authorization expired; reconnect your account.",409);
 t=await exchange({grant_type:"refresh_token",refresh_token:t.refresh});
 const updated=ok(await admin.from(accounts).update({tokens_cipher:await seal(key,t,aad)}).eq("user_id",row.user_id).eq("lease_until",lease).select("user_id").maybeSingle());
 if(!updated)throw new Err("Garmin connection changed.",409);
 return t.access;
}
async function disconnect(uid:string){
 const c=await account(uid);
 if(!c)return {ok:true};
 const locked=await lock(uid,false);if(!locked)throw new Err("Garmin synchronization is busy; retry shortly.",409);
 try{
  // Stop imports first; retain credentials only if remote revocation needs retrying.
  ok(await admin.from(accounts).update({enabled:false,permissions:[]}).eq("user_id",uid).eq("lease_until",locked.lease));
  ok(await admin.from(queue).delete().eq("user_id",uid));
  const token=await access(locked.row,locked.lease);
  await garminGet("/user/registration",token,"DELETE");
  ok(await admin.from(accounts).delete().eq("user_id",uid).eq("lease_until",locked.lease));
  return {ok:true};
 }catch(e){
  await admin.from(accounts).update({last_error:"Local imports stopped. Garmin revocation needs retry; you can also remove access in Garmin Connect."}).eq("user_id",uid);
  throw new Err("Local imports stopped, but Garmin revocation could not be confirmed. Retry or remove WorkoutBuddy in Garmin Connect.",502);
 }finally{await release(uid,locked.lease);}
}
async function webhook(req:Request){
 if(!configReady())throw new Err("Garmin delivery is not enabled.",503);
 const path=new URL(req.url).pathname.split("/").filter(Boolean);
 const provided=path.at(-1)||"";
 if(path.at(-2)!=="webhook"||provided!==env("GARMIN_WEBHOOK_SECRET"))throw new Err("Unauthorized webhook.",401);
 const data=await bodyJson(req,512*1024);
 if(!data||typeof data!=="object"||Array.isArray(data))throw new Err("Invalid Garmin payload.");
 // Garmin account ID is the stable identity; never trust a WorkoutBuddy owner ID from a callback.
 const removals=Array.isArray(data.deregistrations)?data.deregistrations:[];
 for(const item of removals.slice(0,200)){
  if(typeof item?.userId==="string")ok(await admin.from(accounts).delete().eq("garmin_user_id",item.userId));
 }
 // Permission changes trigger a fresh permission read before every download.
 // If Garmin explicitly reports no export permission, immediately stop pending work.
 const changes=Array.isArray(data.userPermissions)?data.userPermissions:[];
 for(const item of changes.slice(0,200)){
  if(typeof item?.userId!=="string"||!Array.isArray(item.permissions))continue;
  const perms=permissionList(item.permissions);
  ok(await admin.from(accounts).update({permissions:perms}).eq("garmin_user_id",item.userId));
  if(!perms.includes("ACTIVITY_EXPORT")){
   const row=ok(await admin.from(accounts).select("user_id").eq("garmin_user_id",item.userId).maybeSingle());
   if(row)ok(await admin.from(queue).delete().eq("user_id",row.user_id));
  }
 }
 const files=Array.isArray(data.activityFiles)?data.activityFiles:[];
 if(files.length>200||removals.length>200||changes.length>200)throw new Err("Garmin batch too large.",413);
 const key=await encryption();
 for(const item of files){
  let ping;try{ping=normalizePing(item);}catch{continue;}
  if(!ping)continue;
  const row=ok(await admin.from(accounts).select("user_id,permissions").eq("garmin_user_id",ping.garminId).eq("enabled",true).maybeSingle());
  if(!row||!row.permissions.includes("ACTIVITY_EXPORT"))continue;
  const receipt=ok(await admin.from("workout_sync_receipts").select("activity_id").eq("user_id",row.user_id).eq("provider","garmin").eq("external_id",ping.external).maybeSingle());
  if(receipt)continue;
  ok(await admin.from(queue).upsert({user_id:row.user_id,external_id:ping.external,callback_url:await seal(key,{url:ping.url},"file:"+row.user_id+":"+ping.external),name:ping.name},{onConflict:"user_id,external_id",ignoreDuplicates:true}));
 }
 return json({ok:true});
}
async function fitDownload(url:string,token:string){
 const r=await fetch(activityUrl(url),{headers:{Authorization:"Bearer "+token,Accept:"application/octet-stream"},redirect:"error",signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw new Err("Garmin FIT download returned HTTP "+r.status+".",r.status===429?429:502);
 const bytes=await bodyBytes(r,12*1024*1024);
 const stream=Stream.fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength));
 if(!Decoder.isFIT(stream))throw new Err("Garmin file was not FIT.",422);
 const d=new Decoder(stream);if(!d.checkIntegrity())throw new Err("Garmin FIT integrity check failed.",422);
 const {messages}=d.read({convertDateTimesToDates:true,applyScaleAndOffset:true,convertTypesToStrings:true,expandSubFields:true,expandComponents:true,mergeHeartRates:true});
 return {bytes,messages};
}
async function processOwner(uid:string,max=2){
 if(!configReady())throw new Err("Garmin delivery not configured.",503);
 const l=await lock(uid);if(!l)return {busy:true,imported:0,matched:0,enriched:0,failed:0};
 const result={imported:0,matched:0,enriched:0,failed:0};
 let error:string|null=null;
 try{
  const c=l.row,token=await access(c,l.lease);
  const perms=await permissions(token);
  const alive=ok(await admin.from(accounts).update({permissions:perms}).eq("user_id",uid).eq("lease_until",l.lease).eq("enabled",true).select("user_id").maybeSingle());
  if(!alive)throw new Err("Garmin authorization changed.",409);
  if(!perms.includes("ACTIVITY_EXPORT")){
   ok(await admin.from(queue).delete().eq("user_id",uid));
   throw new Err("Garmin activity export permission is no longer granted.",403);
  }
  const jobs=ok(await admin.from(queue).select("*").eq("user_id",uid).lte("next_attempt",now()).order("created_at").limit(max));
  const p=ok(await admin.from("profiles").select("hr_zones").eq("user_id",uid).maybeSingle());
  const key=await encryption();
  for(const job of jobs){
   try{
    if(Date.now()-Date.parse(job.created_at)>24*3600000)throw new Err("Garmin download link expired; manual FIT import may be required.",410);
    const {url}=await unseal(key,job.callback_url,"file:"+uid+":"+job.external_id);
    const {bytes,messages}=await fitDownload(url,token);
    const model=fitModel(messages,job.name),digest=await shaHex(bytes),path=uid+"/sync/garmin/"+digest+".fit";
    const current=await account(uid);
    if(!current?.enabled||current.lease_until!==l.lease||!current.permissions.includes("ACTIVITY_EXPORT"))throw new Err("Garmin authorization changed.",409);
    const stored=await admin.storage.from("workout-files").upload(path,bytes,{upsert:false,contentType:"application/octet-stream"});
    if(stored.error&&!/already exists|duplicate/i.test(String(stored.error.message)))throw new Err("FIT source file could not be stored.",503);
    const {activity,stream}=buildActivity(model,p?.hr_zones||{},digest,path);
    activity.metrics_json.garmin_oauth=true;
    const out=ok(await admin.rpc("garmin_oauth_import",{p_user:uid,p_garmin:c.garmin_user_id,p_external:job.external_id,p_activity:activity,p_stream:stream}));
    if(out.status==="imported")result.imported++;else result.matched++;
    if(out.enriched)result.enriched++;
    ok(await admin.from(queue).delete().eq("id",job.id).eq("user_id",uid));
   }catch(e){
    result.failed++;error=e instanceof Err?e.message:"Garmin FIT import failed.";
    if(e instanceof Err&&e.status===410)ok(await admin.from(queue).delete().eq("id",job.id).eq("user_id",uid));
    else ok(await admin.from(queue).update({attempts:job.attempts+1,next_attempt:new Date(Date.now()+Math.min(3600,60*2**Math.min(6,job.attempts))*1000).toISOString()}).eq("id",job.id).eq("user_id",uid));
    if(e instanceof Err&&e.status===429)break;
   }
  }
  await admin.from(accounts).update({last_sync_at:now(),last_error:error}).eq("user_id",uid).eq("lease_until",l.lease);
  return result;
 }catch(e){
  await admin.from(accounts).update({last_error:e instanceof Err?e.message:"Garmin synchronization failed."}).eq("user_id",uid).eq("lease_until",l.lease);
  throw e;
 }finally{await release(uid,l.lease);}
}
async function scheduled(){
 if(!configReady())return {enabled:false};
 // Delete expired authorization states; only process pending deliveries.
 ok(await admin.from(states).delete().lt("expires_at",now()));
 const rows=ok(await admin.from(queue).select("user_id").lte("next_attempt",now()).order("created_at").limit(20));
 let processed=0;
 for(const uid of [...new Set<string>(rows.map((r:any)=>r.user_id))].slice(0,2)){
  try{await processOwner(uid,1);processed++;}catch{/* status stored privately */}
 }
 return {processed};
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
 if(req.method!=="POST")return json({error:"Method not allowed."},405);
 try{
  if(new URL(req.url).pathname.includes("/webhook/"))return await webhook(req);
  const cron=req.headers.get("x-workoutbuddy-cron");
  if(cron){
   if(!/^[a-f0-9]{64}$/.test(cron)||!ok(await admin.rpc("workout_sync_check_cron",{p_token:cron})))throw new Err("Unauthorized scheduler.",401);
   return json(await scheduled());
  }
  const uid=await owner(req),body=await bodyJson(req,16384);
  if(body.action==="status")return json(await status(uid));
  if(body.action==="start")return json(await start(uid,body.consent));
  if(body.action==="finish")return json(await finish(uid,body));
  if(body.action==="disconnect")return json(await disconnect(uid));
  if(body.action==="sync")return json(await processOwner(uid));
  if(body.action==="ai_consent"){
   if(typeof body.consent!=="boolean"||body.consent&&!aiApproved())throw new Err("External AI processing is not approved.");
   ok(await admin.from(guard).upsert({user_id:uid,consent:body.consent,consent_updated_at:now()},{onConflict:"user_id"}));
   return json({ok:true});
  }
  throw new Err("Unknown Garmin action.");
 }catch(e){return json({error:e instanceof Err?e.message:"Garmin integration unavailable."},e instanceof Err?e.status:500);}
});
