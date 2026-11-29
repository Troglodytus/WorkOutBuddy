/* Run with: node --test tests/stats_trend.test.js */
const test=require("node:test");
const assert=require("node:assert/strict");
const {buildFit}=require("../docs/stats_trend.js");

function pts(fn,count=8){return Array.from({length:count},(_,x)=>({x,y:fn(x)}));}
test("linear regression fits known slope, has high R2 and no extrapolation",()=>{
  const r=buildFit(pts(x=>2.5*x+3),"linear");
  assert.ok(r.ok);assert.ok(r.r2>.99999);assert.equal(r.x[0],0);
  assert.equal(r.x.at(-1),7);assert.ok(Math.abs(r.y[0]-3)<1e-8);
});
test("quadratic regression captures curvature",()=>{
  const r=buildFit(pts(x=>4+2*x+x*x),"quadratic");
  assert.ok(r.ok);assert.ok(r.r2>.99999);
});
test("exponential regression fits positive values and rejects nonpositive Y",()=>{
  const yes=buildFit(pts(x=>3*Math.exp(.2*x)),"exponential");
  assert.ok(yes.ok);assert.ok(yes.r2>.99999);
  const no=buildFit(pts(x=>x-3),"exponential");
  assert.equal(no.ok,false);assert.match(no.reason,/positive/i);
});
test("logarithmic regression follows concave trends",()=>{
  const r=buildFit(pts(x=>4+3*Math.log1p(9*x/7)),"logarithmic");
  assert.ok(r.ok);assert.ok(r.r2>.99999);
});
test("date X produces valid ISO-8601 trend coordinates",()=>{
  const start=Date.UTC(2026,0,1);
  const rows=pts(i=>125+i*2).map(p=>({x:new Date(start+p.x*86400000).toISOString(),y:p.y}));
  const r=buildFit(rows,"linear",true);
  assert.ok(r.ok);assert.ok(r.r2>.99999);
  assert.equal(r.x[0],rows[0].x);assert.equal(r.x.at(-1),rows.at(-1).x);
});
test("a five-workout moving average is not misrepresented as regression",()=>{
  const r=buildFit(pts(x=>x+1,6),"moving5");
  assert.ok(r.ok);assert.equal(r.r2,null);
  assert.equal(r.y.at(-1),4);assert.match(r.note,/not regression/i);
});
test("degenerate and sparse X data cannot create a fitted curve",()=>{
  assert.equal(buildFit([{x:1,y:2},{x:1,y:3}],"linear").ok,false);
  assert.equal(buildFit([{x:1,y:2},{x:2,y:3}],"quadratic").ok,false);
});
test("numeric models exclude missing or non-numeric Y",()=>{
  const r=buildFit([{x:1,y:10},{x:2,y:null},{x:3,y:20},{x:4,y:25}],"linear");
  assert.ok(r.ok);assert.equal(r.count,3);
});
