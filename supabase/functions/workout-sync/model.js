/* Shared synchronization normalization. No credentials or database access here. */
function num(v) {
  if(v==null||v===""||typeof v==="boolean")return null;
  const x=Number(v);return Number.isFinite(x)?x:null;
}
function bounded(v,lo,hi){const x=num(v);return x!==null&&x>=lo&&x<=hi?x:null;}
function stamp(v){
  if(v instanceof Date)return Number.isFinite(v.getTime())?v.getTime():null;
  if(typeof v!=="string")return null;
  const iso=v.trim().replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?:\s+)([+-]\d\d)(\d\d)$/,"$1T$2$3:$4");
  const t=Date.parse(iso);return Number.isFinite(t)?t:null;
}
function sportCategory(v){
  const s=String(v||"").toLowerCase().replace(/[^a-z0-9]/g,"");
  if(s.includes("run"))return "run";
  if(/ride|bike|cycling|biking|ergo/.test(s))return "bike";
  if(/strength|weight/.test(s))return "strength";
  if(/hike|hik|walk/.test(s))return "hike";
  return "other";
}
function quantity(q,kind){
  if(!q||typeof q!=="object")return null;
  const v=num(q.qty),u=String(q.units||"").trim().toLowerCase();
  if(v===null)return null;
  if(kind==="distance"){
    const factors={m:1,km:1000,mi:1609.344,yd:.9144,ft:.3048};
    return Object.hasOwn(factors,u)?v*factors[u]:null;
  }
  if(kind==="speed"){
    const factors={"m/s":1,"km/hr":1/3.6,"km/h":1/3.6,"mi/hr":.44704,"mph":.44704};
    return Object.hasOwn(factors,u)?v*factors[u]:null;
  }
  if(kind==="energy")return u==="kcal"?v:u==="kj"?v/4.184:null;
  if(kind==="hr"||kind==="cadence")return /^(count\/min|bpm|rpm|spm|steps\/min)$/.test(u)?v:null;
  if(kind==="power")return u==="w"?v:null;
  return null;
}
function sumValid(xs){let sum=0,count=0;for(const x of xs)if(Number.isFinite(x)){sum+=x;count++;}return count?sum:null;}
function avg(xs){const s=sumValid(xs);return s===null?null:s/xs.filter(Number.isFinite).length;}
function max(xs){let m=null;for(const x of xs)if(Number.isFinite(x)&&(m===null||x>m))m=x;return m;}
function getArray(v){return Array.isArray(v)?v:[];}
function haversine(a,b){
  if(a.lat==null||a.lon==null||b.lat==null||b.lon==null)return null;
  const rad=Math.PI/180,dy=(b.lat-a.lat)*rad,dx=(b.lon-a.lon)*rad;
  const q=Math.sin(dy/2)**2+Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin(dx/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(q),Math.sqrt(Math.max(0,1-q)));
}
function thin(points,limit=4000){
  if(points.length<=limit)return points;
  return Array.from({length:limit},(_,i)=>points[Math.round(i*(points.length-1)/(limit-1))]);
}
function fitModel(messages,name){
  const records=getArray(messages?.recordMesgs||messages?.record);
  const sessions=getArray(messages?.sessionMesgs||messages?.session);
  const laps=getArray(messages?.lapMesgs||messages?.lap);
  if(!sessions.length&&!records.length)throw Error("FIT contains no activity");
  const starts=sessions.map(s=>stamp(s.startTime)).filter(Number.isFinite);
  const first=records.find(r=>stamp(r.timestamp)!==null);
  const start=starts.length?Math.min(...starts):stamp(first?.timestamp);
  if(start===null)throw Error("FIT has no valid start time");
  const sports=[...new Set(sessions.map(s=>String(s.sport||"Workout")))];
  const sport=sports.length===1?sports[0]:sports.length>1?"Multisport":"Workout";
  function coordinate(x,limit){const v=num(x);return v===null?null:bounded(v*180/2147483648,-limit,limit);}
  const points=[];
  for(const r of records){
    const t=stamp(r.timestamp);if(t===null||t<start||t-start>172800000)continue;
    const distance=bounded(r.distance,0,2000000);
    const speed=bounded(r.enhancedSpeed??r.speed,0,100);
    const lat=coordinate(r.positionLat,90),lon=coordinate(r.positionLong,180);
    points.push({time:new Date(t).toISOString(),elapsed_s:(t-start)/1000,
      lat:lat!==null&&lon!==null?lat:null,lon:lat!==null&&lon!==null?lon:null,
      alt:bounded(r.enhancedAltitude??r.altitude,-1000,15000),distance_m:distance,distance_calc_m:distance,
      hr:bounded(r.heartRate,30,250),cadence:bounded(r.cadence,0,300),
      watts:bounded(r.power,0,3000),speed_mps:speed,raw_speed_mps:speed});
  }
  points.sort((a,b)=>a.elapsed_s-b.elapsed_s);
  const total=(rows,key)=>rows.length&&rows.every(r=>bounded(r[key],0,2000000)!==null)?sumValid(rows.map(r=>num(r[key]))):null;
  const duration=total(sessions,"totalTimerTime")??total(sessions,"totalElapsedTime")??points.at(-1)?.elapsed_s??null;
  const elapsed=total(sessions,"totalElapsedTime")??points.at(-1)?.elapsed_s??duration;
  const distance=total(sessions,"totalDistance")??max(points.map(p=>p.distance_m));
  const calories=total(sessions,"totalCalories")??total(laps,"totalCalories");
  return {start,duration,elapsed,distance,sport,name:String(name||sport),points,
    avgHr:sessions.length===1?bounded(sessions[0].avgHeartRate,30,250):null,
    maxHr:max(sessions.map(s=>bounded(s.maxHeartRate,30,250))),
    avgPower:sessions.length===1?bounded(sessions[0].avgPower,0,3000):null,
    cadence:sessions.length===1?bounded(sessions[0].avgCadence,0,300):null,
    ascent:total(sessions,"totalAscent"),descent:total(sessions,"totalDescent"),calories,
    caloriesSource:calories!==null?"fit_summary":"not_in_file"};
}
function appleModel(w){
  const start=stamp(w.start),end=stamp(w.end);
  const duration=bounded(w.duration,0,172800);
  if(start===null||end===null||end<start||duration===null||end-start>172800000)throw Error("Invalid Apple workout timing");
  const sport=String(w.name||"Workout").slice(0,200);
  const distance=bounded(quantity(w.distance,"distance"),0,2000000);
  const active=bounded(quantity(w.activeEnergyBurned,"energy"),0,100000);
  const totalEnergy=bounded(quantity(w.totalEnergy,"energy"),0,100000);
  const pointsByTime=new Map();
  function point(t){
    if(t===null||t<start||t>end)return null;
    if(!pointsByTime.has(t))pointsByTime.set(t,{time:new Date(t).toISOString(),elapsed_s:(t-start)/1000,
      lat:null,lon:null,alt:null,distance_m:null,distance_calc_m:null,hr:null,cadence:null,watts:null,speed_mps:null,raw_speed_mps:null});
    return pointsByTime.get(t);
  }
  for(const r of getArray(w.route)){
    const p=point(stamp(r.timestamp));if(!p)continue;
    const lat=bounded(r.latitude,-90,90),lon=bounded(r.longitude,-180,180);
    if(lat!==null&&lon!==null){p.lat=lat;p.lon=lon;}
    p.alt=bounded(r.altitude,-1000,15000);
    p.speed_mps=p.raw_speed_mps=bounded(r.speed,0,100);
  }
  const hr=[];
  for(const r of getArray(w.heartRateData)){
    const t=stamp(r.date),p=point(t);if(!p)continue;
    const value=bounded(r.Avg??r.qty,30,250);
    if(value!==null){p.hr=value;hr.push({t,value});}
  }
  for(const [keys,field,kind,upper] of [
    [["cyclingCadence","runningCadence"],"cadence","cadence",300],
    [["cyclingPower","runningPower"],"watts","power",3000],
    [["cyclingSpeed","runningSpeed"],"speed_mps","speed",100]
  ]){
    const series=keys.map(k=>getArray(w[k])).find(a=>a.length)||[];
    for(const r of series){
      const p=point(stamp(r.date));if(!p)continue;
      const v=bounded(quantity(r,kind),0,upper);
      if(v!==null){p[field]=v;if(field==="speed_mps")p.raw_speed_mps=v;}
    }
  }
  const distKeys=sportCategory(sport)==="bike"?["cyclingDistance"]:sport.toLowerCase().includes("swim")?["swimDistance"]:["walkingAndRunningDistance"];
  const increments=distKeys.map(k=>getArray(w[k])).find(a=>a.length)||[];
  const byTime=new Map();
  for(const d of increments){
    const t=stamp(d.date),v=bounded(quantity(d,"distance"),0,200000);
    // Duplicate HealthKit sources at the same timestamp are not summed.
    if(t!==null&&t>=start&&t<=end&&v!==null)byTime.set(t,Math.max(byTime.get(t)||0,v));
  }
  let cumulative=0;
  for(const [t,value] of [...byTime.entries()].sort((a,b)=>a[0]-b[0])){
    cumulative+=value;
    const p=point(t);if(p)p.distance_m=p.distance_calc_m=cumulative;
  }
  const points=[...pointsByTime.entries()].sort((a,b)=>a[0]-b[0]).map(e=>e[1]);
  // Use route distance if HealthKit did not provide distance series. Never
  // synthesize a route or distance for indoor sessions without position data.
  if(!byTime.size){
    let prev=null,dist=0;
    for(const p of points)if(p.lat!==null&&p.lon!==null){
      if(prev){const d=haversine(prev,p),dt=p.elapsed_s-prev.elapsed_s;if(dt>0&&dt<=120&&d!==null&&d/dt<60)dist+=d;}
      p.distance_m=p.distance_calc_m=dist;prev=p;
    }
  }
  // Fill short gaps between actual HR samples only; no long-gap extrapolation.
  hr.sort((a,b)=>a.t-b.t);
  let j=0;
  for(const p of points){
    const t=start+p.elapsed_s*1000;
    while(j+1<hr.length&&hr[j+1].t<t)j++;
    if(p.hr===null&&j+1<hr.length&&hr[j].t<=t&&t<=hr[j+1].t&&hr[j+1].t-hr[j].t<=30000&&hr[j+1].t>hr[j].t)
      p.hr=hr[j].value+(hr[j+1].value-hr[j].value)*(t-hr[j].t)/(hr[j+1].t-hr[j].t);
  }
  return {start,duration,elapsed:(end-start)/1000,distance:distance??max(points.map(p=>p.distance_m)),
    sport,name:sport,points,avgHr:bounded(quantity(w.heartRate?.avg??w.avgHeartRate,"hr"),30,250),
    maxHr:bounded(quantity(w.heartRate?.max??w.maxHeartRate,"hr"),30,250),
    cadence:bounded(quantity(w.stepCadence,"cadence"),0,300),
    ascent:bounded(quantity(w.elevationUp,"distance"),0,100000),
    descent:bounded(quantity(w.elevationDown,"distance"),0,100000),
    calories:active??totalEnergy,caloriesSource:active!==null?"apple_active_energy":totalEnergy!==null?"apple_total_energy":"not_in_file",
    recordingSource:typeof w.source?.name==="string"?w.source.name.slice(0,120):null};
}
function buildActivity(model,zones={},hash=null,rawPath=null){
  const {start,duration}=model;
  if(!Number.isFinite(start)||duration===null||duration<0||duration>172800)throw Error("Invalid workout summary");
  const pts=model.points||[],zone=[0,0,0,0,0];
  const limits=[num(zones.z1_max)??130,num(zones.z2_max)??150,num(zones.z3_max)??165,num(zones.z4_max)??178];
  for(let i=1;i<pts.length;i++){
    const p=pts[i],dt=p.elapsed_s-pts[i-1].elapsed_s;
    if(p.hr===null||pts[i-1].hr===null||dt<=0||dt>30)continue;
    let k=limits.findIndex(x=>p.hr<=x);if(k<0)k=4;zone[k]+=dt;
  }
  const ztotal=sumValid(zone),distance=bounded(model.distance,0,2000000),category=sportCategory(model.sport);
  const iso=new Date(start).toISOString(),energy=bounded(model.calories,0,100000);
  const activity={name:String(model.name||model.sport||"Workout").slice(0,240),sport_type:String(model.sport||"Workout").slice(0,100),
    sport_category:category,start_time:iso,original_start_time:iso,duration_s:duration,moving_time_s:duration,
    elapsed_time_s:bounded(model.elapsed,0,172800)??duration,distance_m:distance,
    elevation_gain_m:model.ascent??null,elevation_loss_m:model.descent??null,
    avg_hr:model.avgHr??avg(pts.map(p=>p.hr)),max_hr:model.maxHr??max(pts.map(p=>p.hr)),
    average_power:model.avgPower??avg(pts.map(p=>p.watts)),cadence_spm:model.cadence??avg(pts.map(p=>p.cadence)),
    avg_pace_min_km:distance>0&&duration>0?duration/60/(distance/1000):null,
    z1_s:ztotal?zone[0]:null,z2_s:ztotal?zone[1]:null,z3_s:ztotal?zone[2]:null,z4_s:ztotal?zone[3]:null,z5_s:ztotal?zone[4]:null,
    easy_zone_fraction:ztotal?(zone[0]+zone[1])/ztotal:null,hard_zone_fraction:ztotal?(zone[3]+zone[4])/ztotal:null,
    training_load_score:ztotal?sumValid(zone.map((s,i)=>s/60*(i+1))):null,
    trimp_score:ztotal?sumValid(zone.map((s,i)=>s/60*[.8,1.5,2.7,5,7][i])):null,
    file_sha256:hash,raw_file_path:rawPath,dedupe_key:[iso.slice(0,19),category,Math.round(duration/10),Math.round((distance??0)/10)].join("|"),
    metrics_json:{parser:"workout-sync-v1",trackpoints:pts.length,stored_trackpoints:Math.min(4000,pts.length),
      calories_kcal:energy,calories_source:model.caloriesSource||"not_in_file",calories_checked_version:1,
      recording_source:model.recordingSource||null,summary_only:pts.length<2}};
  return {activity,stream:{points:thin(pts)}};
}
export {appleModel,fitModel,buildActivity,sportCategory,quantity,stamp};
