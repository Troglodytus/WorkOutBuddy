/* Run with: node --test tests/workout_profile_fallback.test.js */
const test=require("node:test");
const assert=require("node:assert/strict");
const {choose}=require("../docs/workout_profile_fallback.js");
test("non-GPS HR only is plotted against elapsed time",()=>{
 const r=choose([{time_min:0,distance_km:0,heart_rate:130},{time_min:1,distance_km:0,heart_rate:140}],"pace_min_km","distance_km");
 assert.equal(r.xKey,"time_min");assert.equal(r.metric,"heart_rate");assert.equal(r.hasGps,false);assert.equal(r.valid,true);
});
test("non-GPS speed and pace remain graphable",()=>{
 const r=choose([{time_min:0,speed_kmh:17,pace_min_km:3.5},{time_min:2,speed_kmh:19,pace_min_km:3.2}],"pace_min_km","distance_km");
 assert.equal(r.metric,"pace_min_km");assert.equal(r.xKey,"time_min");
});
test("cadence can be selected without a route",()=>{
 const r=choose([{time_min:0,cadence:70},{time_min:2,cadence:75}],"cadence","time_min");
 assert.equal(r.metric,"cadence");assert.equal(r.valid,true);assert.equal(r.hasGps,false);
});
test("GPS workouts keep distance axis",()=>{
 const r=choose([{time_min:0,distance_km:0,lat:47,lon:13,pace_min_km:6},{time_min:1,distance_km:1.2,lat:47.1,lon:13.1,pace_min_km:5.8}],"pace_min_km","distance_km");
 assert.equal(r.xKey,"distance_km");assert.equal(r.hasGps,true);
});
test("no valid sampled metrics leaves chart unavailable",()=>{
 const r=choose([{time_min:0},{time_min:1}],"pace_min_km","distance_km");
 assert.equal(r.valid,false);
});
