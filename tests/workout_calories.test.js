/* node --test tests/workout_calories.test.js */
const test=require("node:test");
const assert=require("node:assert/strict");
const {tcxCalories,fitCalories,nonnegative,fromStoredMetadata}=require("../docs/workout_calories.js");
function lap(calories){
  return {localName:"Lap",children:calories==null?[]:[{localName:"Calories",textContent:String(calories)}]};
}
function tcx(...laps){
  return {getElementsByTagName:()=>[{localName:"Activity",children:laps}]};
}
test("TCX multi-lap Calories fields are summed once",()=>{
  assert.deepEqual(tcxCalories(tcx(lap(240),lap(165))),{value:405,source:"tcx_laps"});
});
test("TCX without lap calorie values is missing, never estimated",()=>{
  assert.deepEqual(tcxCalories(tcx(lap(null))),{value:null,source:null});
});
test("FIT session calories override lap totals to avoid double counting",()=>{
  assert.deepEqual(fitCalories({
    sessionMesgs:[{totalCalories:400}],
    lapMesgs:[{totalCalories:150},{totalCalories:250}]
  }),{value:400,source:"fit_sessions"});
});
test("FIT uses complete lap totals if no sessions have recorded energy",()=>{
  assert.deepEqual(fitCalories({lapMesgs:[{totalCalories:75},{totalCalories:83}]}),{value:158,source:"fit_laps"});
});
test("FIT missing and partial series never invent calories",()=>{
  assert.equal(fitCalories({}).value,null);
  assert.equal(fitCalories({sessionMesgs:[{},{}],lapMesgs:[{},{}]}).value,null);
  assert.equal(fitCalories({sessionMesgs:[{totalCalories:140},{}]}).value,null);
});
test("Calorie value validation rejects unknown/negative/boolean",()=>{
  assert.equal(nonnegative(null),null);
  assert.equal(nonnegative(""),null);
  assert.equal(nonnegative(false),null);
  assert.equal(nonnegative("-1"),null);
  assert.equal(nonnegative("123.5"),123.5);
  assert.equal(nonnegative(0),0);
});
test("Persisted calorie metadata reads without affecting workout values",()=>{
  assert.equal(fromStoredMetadata({metrics_json:{calories_kcal:347,trackpoints:1000}}),347);
  assert.equal(fromStoredMetadata({metrics_json:{calories_kcal:null}}),null);
});
