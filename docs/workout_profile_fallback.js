/* Choose a valid time/distance axis and actually recorded Y metric even when
   a workout has no GPS coordinates and no distance-derived pace. */
(function(root){
  "use strict";
  const preference=["pace_min_km","heart_rate","cadence","power_w",
    "speed_kmh","altitude_m","grade_pct","zone"];
  const finite=x=>x!==null&&x!==undefined&&x!==""&&Number.isFinite(Number(x));
  function choose(rows,selectedMetric,selectedAxis,secondary=[]){
    const sets=[rows||[],...(secondary||[])];
    const valid=(key,xKey)=>sets.some(list=>
      list.filter(r=>finite(r?.[xKey])&&finite(r?.[key])).length>=2
    );
    const distanceAvailable=sets.some(list=>{const values=list.map(r=>finite(r?.distance_km)?Number(r.distance_km):null).filter(v=>v!==null);return values.length>=2&&Math.max(...values)-Math.min(...values)>0.001;});
    const xKey=selectedAxis==="distance_km"&&distanceAvailable?"distance_km":"time_min";
    const choices=[selectedMetric,...preference].filter((value,i,all)=>value&&all.indexOf(value)===i);
    const metric=choices.find(key=>valid(key,xKey))||selectedMetric||"heart_rate";
    return {metric,xKey,valid:valid(metric,xKey),
      hasGps:sets.some(list=>list.filter(r=>finite(r?.lat)&&finite(r?.lon)).length>=2)};
  }
  const api={choose};
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
  if(root)root.WorkoutBuddyViewerFallback=api;
})(typeof window!=="undefined"?window:null);
