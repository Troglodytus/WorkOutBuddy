// Publicly documented Garmin OAuth 2.0 PKCE endpoints. No private API scraping.
export const AUTHORIZE="https://connect.garmin.com/oauth2Confirm";
export const TOKEN="https://connectapi.garmin.com/di-oauth2-service/oauth/token";
export const API="https://apis.garmin.com/wellness-api/rest";
const enc=new TextEncoder(),dec=new TextDecoder();
export function b64url(bytes){return btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");}
function from64(s){if(!/^[A-Za-z0-9_-]+$/.test(s))throw Error("Invalid encoding");const raw=atob(s.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-s.length%4)%4));return Uint8Array.from(raw,c=>c.charCodeAt(0));}
export const random=()=>b64url(crypto.getRandomValues(new Uint8Array(32)));
export async function hash(s){return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256",typeof s==="string"?enc.encode(s):s)));}
export async function shaHex(bytes){return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");}
export async function keyFromHex(hex){
 if(!/^[0-9a-f]{64}$/i.test(hex))throw Error("Invalid encryption key");
 return crypto.subtle.importKey("raw",Uint8Array.from(hex.match(/../g),x=>parseInt(x,16)),"AES-GCM",false,["encrypt","decrypt"]);
}
export async function seal(key,object,aad){
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const buf=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:enc.encode(aad)},key,enc.encode(JSON.stringify(object))));
 return "v1."+b64url(iv)+"."+b64url(buf);
}
export async function unseal(key,cipher,aad){
 const [version,iv,buf,...rest]=cipher.split(".");
 if(version!=="v1"||rest.length)throw Error("Invalid ciphertext");
 const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:from64(iv),additionalData:enc.encode(aad)},key,from64(buf));
 return JSON.parse(dec.decode(plain));
}
export function activityUrl(value){
 if(typeof value!=="string"||value.length>4096)throw Error("Invalid Garmin file URL");
 const u=new URL(value);
 if(u.origin!=="https://apis.garmin.com"||u.pathname!=="/wellness-api/rest/activityFile"||u.username||u.password||u.hash||!u.search)throw Error("Unexpected Garmin file URL");
 return u.href;
}
export function normalizePing(item){
 const uid=item?.userId, id=item?.activityId??item?.summaryId;
 if(typeof uid!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(uid)||!["string","number"].includes(typeof id)||!/^[A-Za-z0-9_-]{1,180}$/.test(String(id)))throw Error("Invalid Garmin event");
 if(String(item.fileType||"").toUpperCase()!=="FIT")return null;
 return {garminId:uid,external:String(id).replace(/-file$/,""),url:activityUrl(item.callbackURL),name:String(item.activityName||"Garmin workout").slice(0,200)};
}
export function tokenRecord(raw,now=Date.now()){
 if(typeof raw?.access_token!=="string"||!raw.access_token||typeof raw.refresh_token!=="string"||!raw.refresh_token||!Number.isFinite(Number(raw.expires_in))||Number(raw.expires_in)<=0)throw Error("Incomplete token response");
 return {access:raw.access_token,refresh:raw.refresh_token,expires:now+Number(raw.expires_in)*1000,refreshExpires:Number(raw.refresh_token_expires_in)>0?now+Number(raw.refresh_token_expires_in)*1000:null};
}
export function permissionList(raw){
 if(!Array.isArray(raw)||!raw.every(x=>typeof x==="string"))throw Error("Invalid permission response");
 return raw.filter(x=>/^[A-Z_]{1,80}$/.test(x)).slice(0,50);
}
