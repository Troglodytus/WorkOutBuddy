// Run: node --test tests/garmin_oauth.test.mjs (Node 22+)
import test from "node:test";
import assert from "node:assert/strict";
import * as m from "../supabase/functions/garmin-connect/oauth.js";

test("RFC 7636 PKCE vector and 256-bit state",async()=>{
 assert.equal(await m.hash("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
 assert.match(m.random(),/^[A-Za-z0-9_-]{43}$/);
 assert.notEqual(m.random(),m.random());
});
test("AES-GCM rejects wrong owner or wrong key",async()=>{
 const key=await m.keyFromHex("ab".repeat(32)),cipher=await m.seal(key,{refresh:"synthetic-secret"},"owner-a");
 assert(!cipher.includes("synthetic-secret"));
 assert.deepEqual(await m.unseal(key,cipher,"owner-a"),{refresh:"synthetic-secret"});
 await assert.rejects(m.unseal(key,cipher,"owner-b"));
 await assert.rejects(m.unseal(await m.keyFromHex("cd".repeat(32)),cipher,"owner-a"));
});
test("Only Garmin HTTPS activity-file callback URLs are allowed",()=>{
 for(const url of ["https://apis.garmin.com.evil.example/wellness-api/rest/activityFile?id=1","http://apis.garmin.com/wellness-api/rest/activityFile?id=1","https://apis.garmin.com/wellness-api/rest/user/id?x=1","https://evil.example/","https://bad@apis.garmin.com/wellness-api/rest/activityFile?id=1"])assert.throws(()=>m.activityUrl(url));
 assert.equal(m.normalizePing({userId:"abc123",activityId:123,fileType:"FIT",callbackURL:"https://apis.garmin.com/wellness-api/rest/activityFile?id=123&token=x"}).external,"123");
 assert.equal(m.normalizePing({userId:"abc123",summaryId:"123-file",fileType:"FIT",callbackURL:"https://apis.garmin.com/wellness-api/rest/activityFile?id=123"}).external,"123");
 assert.equal(m.normalizePing({userId:"a",activityId:1,fileType:"GPX"}),null);
});
test("Token expiry and permissions are validated",()=>{
 assert.equal(m.tokenRecord({access_token:"a",refresh_token:"r",expires_in:86400,refresh_token_expires_in:7776000},100).expires,86400100);
 assert.throws(()=>m.tokenRecord({access_token:"a",expires_in:86400}));
 assert.deepEqual(m.permissionList(["ACTIVITY_EXPORT","<script>"]),["ACTIVITY_EXPORT"]);
});
