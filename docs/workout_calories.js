/* Device-reported energy from TCX Lap Calories or FIT session/lap totalCalories.
   Never substitute duration/HR estimates when the file has no calorie field. */
(function(root){
  "use strict";
  const nonnegative=value=>{
    if(value===null||value===undefined||value===""||typeof value==="boolean")return null;
    const n=Number(value);
    return Number.isFinite(n)&&n>=0&&n<=100000?n:null;
  };
  function localChildren(node,name){
    return Array.from(node?.children||node?.childNodes||[]).filter(n=>
      n?.localName===name||n?.nodeName===name);
  }
  function tcxCalories(xml){
    const activities=Array.from(xml?.getElementsByTagName("*")||[]).filter(n=>n.localName==="Activity");
    const activity=activities[0];
    if(!activity)return {value:null,source:null};
    const laps=localChildren(activity,"Lap");
    let sum=0,count=0;
    for(const lap of laps){
      const field=localChildren(lap,"Calories")[0];
      const kcal=nonnegative(field?.textContent?.trim());
      if(kcal!==null){sum+=kcal;count++;}
    }
    return count?{value:Math.round(sum),source:"tcx_laps"}:{value:null,source:null};
  }
  function list(value){return Array.isArray(value)?value:value?[value]:[];}
  function fitCalories(messages){
    const sessions=list(messages?.sessionMesgs||messages?.session);
    const laps=list(messages?.lapMesgs||messages?.lap);
    for(const [items,source] of [[sessions,"fit_sessions"],[laps,"fit_laps"]]){
      let sum=0,count=0;
      for(const row of items){
        const value=nonnegative(row?.totalCalories??row?.total_calories);
        if(value!==null){sum+=value;count++;}
      }
      // Never sum sessions + laps: laps are normally included in session total.
      if(count===items.length&&count>0)return {value:Math.round(sum),source};
    }
    return {value:null,source:null};
  }
  function fromStoredMetadata(a){
    const m=a?.metrics_json&&typeof a.metrics_json==="object"?a.metrics_json:{};
    return nonnegative(m.calories_kcal??a?.calories_kcal);
  }
  const api={tcxCalories,fitCalories,fromStoredMetadata,nonnegative};
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
  if(root)root.WorkoutBuddyCalories=api;
})(typeof window!=="undefined"?window:null);
