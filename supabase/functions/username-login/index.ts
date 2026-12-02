import { createClient } from "npm:@supabase/supabase-js@2.95.0";

// Public username/password authentication gateway.
// Supabase password hashes remain managed exclusively by Supabase Auth.
// Admin-only username -> auth.user_id mapping is never returned to the browser.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const jsonHeaders = {...cors, "Content-Type":"application/json", "Cache-Control":"no-store", "Pragma":"no-cache"};
const response = (body: Record<string, unknown>, status=200) =>
  new Response(JSON.stringify(body),{status,headers:jsonHeaders});
const failure = () => response({error:"Invalid username or password."},401);
function keys(){
  const parse = (s?:string) => {try{return JSON.parse(s || "{}")}catch{return {}}};
  const pub=parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS"));
  const secret=parse(Deno.env.get("SUPABASE_SECRET_KEYS"));
  return {
    apiUrl:Deno.env.get("SUPABASE_URL") || "",
    publicKey:pub.default || Deno.env.get("SUPABASE_ANON_KEY") || "",
    secretKey:secret.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || ""
  };
}
Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response(null,{status:204,headers:cors});
  if(req.method!=="POST")return response({error:"Method not allowed."},405);
  try{
    const raw=await req.text();
    if(raw.length>2048)return failure();
    const data=JSON.parse(raw);
    const username=typeof data?.username==="string"?data.username.trim().toLowerCase():"";
    const password=typeof data?.password==="string"?data.password:"";
    const mode=data?.mode==="verify"?"verify":"login";
    if(!/^[a-z][a-z0-9._-]{2,31}$/.test(username)||!password||password.length>256)return failure();
    const {apiUrl,publicKey,secretKey}=keys();
    if(!apiUrl||!publicKey||!secretKey)return response({error:"Username login service is not configured."},503);
    const noPersist={auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}};
    const admin=createClient(apiUrl,secretKey,noPersist);
    const authClient=createClient(apiUrl,publicKey,noPersist);
    // Account mappings are RLS protected and are queried with the server-only key.
    const {data:mapping,error:lookupError}=await admin.from("login_usernames")
      .select("user_id").eq("username",username).maybeSingle();
    if(lookupError){return response({error:"Username login service is unavailable."},503);}
    if(!mapping)return failure();
    const {data:record,error:userError}=await admin.auth.admin.getUserById(mapping.user_id);
    if(userError||!record?.user?.email)return failure();
    const {data:login,error:loginError}=await authClient.auth.signInWithPassword({
      email:record.user.email,password
    });
    if(loginError||!login?.session||login.user?.id!==mapping.user_id)return failure();
    if(mode==="verify"){
      const token=req.headers.get("Authorization")?.replace(/^Bearer\s+/i,"")||"";
      if(!token)return failure();
      const {data:caller,error:callerError}=await admin.auth.getUser(token);
      if(callerError||caller.user?.id!==mapping.user_id)return failure();
      return response({verified:true});
    }
    return response({
      access_token:login.session.access_token,
      refresh_token:login.session.refresh_token
    });
  }catch(_err){
    return failure();
  }
});
