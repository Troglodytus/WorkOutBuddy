// Intervals wellness is calendar-dated, not timestamped. No inferred device identity.
const fields={
 weight:["weight_kg",30,250],vo2max:["vo2max",15,90],restingHR:["resting_hr_bpm",25,180],
 hrvSDNN:["hrv_sdnn_ms",0.1,500],hrv:["hrv_rmssd_ms",0.1,500],
 sleepSecs:["sleep_hours",0,86400,1/3600],avgSleepingHR:["sleeping_hr_bpm",25,180],
 sleepScore:["sleep_score",0,100],readiness:["readiness",0,100],fatigue:["fatigue",0,4],
 stress:["stress",0,4],respiration:["respiration_bpm",1,100],spO2:["spo2_pct",50,100],
 steps:["steps",0,200000]
};
function normalizeWellness(rows,oldest,newest){
 if(!Array.isArray(rows))throw Error("Unexpected Intervals wellness response");
 const byDate=new Map();
 for(const row of rows){
   const day=row?.id;
   if(typeof day!=="string"||!/^\d{4}-\d\d-\d\d$/.test(day)||day<oldest||day>newest)continue;
   const t=Date.parse(day+"T00:00:00Z");
   if(!Number.isFinite(t)||new Date(t).toISOString().slice(0,10)!==day)continue;
   const data={};
   for(const [key,[name,min,max,factor=1]] of Object.entries(fields)){
     // Intervals generates temporary values from athlete settings. They are
     // not independent observations and must not enter trends or profile updates.
     if((key==="weight"&&row.tempWeight===true)||(key==="restingHR"&&row.tempRestingHR===true))continue;
     const v=row[key];
     if(typeof v!=="number"||!Number.isFinite(v)||v<min||v>max)continue;
     data[name]=Math.round(v*factor*1000)/1000;
   }
   if(Object.keys(data).length)byDate.set(day,{...(byDate.get(day)||{}),...data});
 }
 return [...byDate.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([day,data])=>({day,data}));
}
export {normalizeWellness};
