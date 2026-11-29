/* Regression helpers for the workout Statistics explorer.
   Fits selected values only, never extrapolates beyond observed x values. */
(function(root){
  "use strict";
  function num(v){
    if(v===null||v===undefined||v===""||typeof v==="boolean")return null;
    const x=Number(v);
    return Number.isFinite(x)?x:null;
  }
  function solve(A,b){
    const n=b.length,M=A.map((row,i)=>[...row,b[i]]);
    for(let i=0;i<n;i++){
      let pivot=i;
      for(let j=i+1;j<n;j++)if(Math.abs(M[j][i])>Math.abs(M[pivot][i]))pivot=j;
      if(Math.abs(M[pivot][i])<1e-10)return null;
      [M[i],M[pivot]]=[M[pivot],M[i]];
      const div=M[i][i];
      for(let k=i;k<=n;k++)M[i][k]/=div;
      for(let j=0;j<n;j++){
        if(j===i)continue;
        const factor=M[j][i];
        for(let k=i;k<=n;k++)M[j][k]-=factor*M[i][k];
      }
    }
    return M.map(row=>row[n]);
  }
  function polynomial(xs,ys,degree){
    const cols=degree+1;
    const A=Array.from({length:cols},()=>new Array(cols).fill(0));
    const b=new Array(cols).fill(0);
    for(let i=0;i<xs.length;i++){
      const powers=[1];
      for(let p=1;p<=2*degree;p++)powers.push(powers[p-1]*xs[i]);
      for(let row=0;row<cols;row++){
        b[row]+=ys[i]*powers[row];
        for(let col=0;col<cols;col++)A[row][col]+=powers[row+col];
      }
    }
    const coeff=solve(A,b);
    return coeff ? z=>coeff.reduce((s,c,i)=>s+c*z**i,0) : null;
  }
  function buildFit(points,method,isDate=false){
    if(!["linear","quadratic","exponential","logarithmic","moving5"].includes(method))return null;
    const items=(points||[]).map(p=>{
      const x=isDate?(p.x?new Date(p.x).getTime():null):num(p.x),y=num(p.y);
      return {x,y};
    }).filter(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)).sort((a,b)=>a.x-b.x);
    const count=items.length;
    const minCount=method==="quadratic"?3:method==="moving5"?2:2;
    if(count<minCount)return {ok:false,reason:"At least "+minCount+" valid points are required.",count};
    const min=items[0].x,max=items[count-1].x,span=max-min;
    const uniqueX=new Set(items.map(p=>p.x)).size;
    if(!(span>0) || uniqueX<(method==="quadratic"?3:2)){
      return {ok:false,reason:"The X values need at least "+(method==="quadratic"?"three":"two")+" distinct positions.",count};
    }
    if(method==="moving5"){
      const x=items.map(p=>isDate?new Date(p.x).toISOString():p.x);
      const y=items.map((p,i)=>{
        const slice=items.slice(Math.max(0,i-4),i+1);
        return slice.reduce((sum,z)=>sum+z.y,0)/slice.length;
      });
      return {ok:true,x,y,count,method,r2:null,note:"Trailing five-workout moving average (smoothing, not regression)."};
    }
    const scaled=x=>2*(x-min)/span-1;
    const t=items.map(p=>scaled(p.x)),y=items.map(p=>p.y);
    let fn=null;
    if(method==="linear")fn=polynomial(t,y,1);
    else if(method==="quadratic")fn=polynomial(t,y,2);
    else if(method==="logarithmic") {
      const positive=t.map(z=>Math.log1p(9*(z+1)/2));
      const f=polynomial(positive,y,1);
      if(f)fn=z=>f(Math.log1p(9*(z+1)/2));
    }else if(method==="exponential"){
      if(y.some(z=>z<=0))return {ok:false,reason:"Exponential regression needs strictly positive Y values.",count};
      const f=polynomial(t,y.map(Math.log),1);
      if(f)fn=z=>Math.exp(f(z));
    }
    if(!fn)return {ok:false,reason:"Unable to fit these values (insufficient independent X data).",count};
    const pred=y.map((_,i)=>fn(t[i]));
    if(pred.some(v=>!Number.isFinite(v)))return {ok:false,reason:"Fit would produce non-finite results.",count};
    const avg=y.reduce((s,v)=>s+v,0)/count;
    const sst=y.reduce((s,v)=>s+(v-avg)**2,0);
    const sse=y.reduce((s,v,i)=>s+(v-pred[i])**2,0);
    const r2=sst>1e-10?1-sse/sst:null;
    const samples=90,xx=[],yy=[];
    for(let i=0;i<samples;i++){
      const X=min+span*i/(samples-1),value=fn(scaled(X));
      if(!Number.isFinite(value))continue;
      xx.push(isDate?new Date(X).toISOString():X);
      yy.push(value);
    }
    return {ok:true,method,x:xx,y:yy,count,r2,
      note:count<(method==="quadratic"?6:4)?"Small sample: the regression may overfit.":""};
  }
  const api={buildFit};
  if(typeof module!=="undefined"&&module.exports)module.exports=api;
  if(root)root.WorkoutBuddyStatsTrend=api;
})(typeof window!=="undefined"?window:null);
