import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

// Tests the same TypeScript helper that the Next.js history endpoint imports.
const source = readFileSync(new URL("../lib/archive-chart-sampler.ts", import.meta.url), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
}).outputText;
const { ArchiveChartSampler, MAX_CHART_POINTS } =
  await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));

function run(total) {
  const sampler = new ArchiveChartSampler();
  for (let i = 0; i < total; i++) {
    sampler.add({ deviceId: "ESP32-ADI-01", receivedAt: new Date(1794232800000 + i * 10000).toISOString(), furnace: i });
  }
  return sampler.finish();
}

test("archive shows empty state when there is no reading", () => {
  const result = run(0);
  assert.equal(result.total, 0);
  assert.deepEqual(result.history, []);
});
test("one point and brief ESP32 sessions render without downsampling", () => {
  for (const count of [1, 2, 11, 29, 299, 300]) {
    const result = run(count);
    assert.equal(result.total, count);
    assert.equal(result.history.length, count);
    assert.equal(result.sampled, false);
    assert.equal(result.chartBucketSeconds, 10);
    assert.equal(result.history.at(-1)?.furnace, count - 1);
  }
});
test("long sessions stay within 300 chart points and include newest record", () => {
  for (const count of [301, 600, 900, 10000, 60480]) {
    const result = run(count);
    assert.equal(result.total, count);
    assert.ok(result.history.length <= MAX_CHART_POINTS);
    assert.ok(result.history.length > 1);
    assert.equal(result.history[0].furnace, 0);
    assert.equal(result.history.at(-1).furnace, count - 1);
    assert.equal(result.sampled, true);
    for (let i = 1; i < result.history.length; i++) {
      assert.ok(result.history[i].furnace > result.history[i-1].furnace);
    }
  }
});

const plotSource = readFileSync(new URL("../lib/history-plot.ts",import.meta.url),"utf8");
const plotJs = ts.transpileModule(plotSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {gasTrends,seriesTrends,buildTrendPlot,plotBreak,plotGapLimit} = await import("data:text/javascript;base64,"+Buffer.from(plotJs).toString("base64"));
const gasPoint = (i,co,deviceId="A") => ({receivedAt:new Date(1794232800000+i*10000).toISOString(),deviceId,co,h2:co,voc:co});
test("gas chart filter is weighted, bounded, and does not modify raw readings",()=>{
  const data=[0,10,30,10,0].map((v,i)=>gasPoint(i,v));
  const original=JSON.stringify(data);
  const result=gasTrends(data);
  assert.equal(result[2].coTrend,130/9);
  assert.equal(JSON.stringify(data),original);
  assert.ok(result.every(p=>p.coTrend>=0 && p.coTrend<=30));
  assert.ok(gasTrends([0,0,0,0,0].map((v,i)=>gasPoint(i,v))).every(p=>p.coTrend===0));
});
test("gas chart filter does not cross missing values, time gaps, or device changes",()=>{
  const data=[gasPoint(0,10),gasPoint(1,null),gasPoint(2,90),gasPoint(100,0),gasPoint(101,100,"B")];
  assert.equal(plotGapLimit(data),60000);
  assert.ok(plotBreak(data[2],data[3],60000));
  assert.deepEqual(gasTrends(data,60000).map(p=>p.coTrend),[10,null,90,0,100]);
  assert.equal(gasTrends([gasPoint(0,42)])[0].coTrend,42);
});

test("all plotted channels use the same weighted filter without changing raw inputs",()=>{
  const raw=[0,10,30,10,0].map((v,i)=>({...gasPoint(i,v),furnace:100+v,stack:50+v,ambient:20+v,humidity:60+v,furanIndex:v}));
  const before=JSON.stringify(raw), p=seriesTrends(raw)[2];
  for(const [key,base] of Object.entries({coTrend:0,h2Trend:0,vocTrend:0,furnaceTrend:100,stackTrend:50,ambientTrend:20,humidityTrend:60,furanTrend:0})){
    assert.ok(Math.abs(p[key]-(base+130/9))<1e-10);
  }
  assert.equal(JSON.stringify(raw),before);
});
test("furan pause and individual missing sensor values stay null; time gaps break all plotted lines",()=>{
  const data=[
    {...gasPoint(0,1),furnace:100,ambient:30,humidity:70,furanIndex:80},
    {...gasPoint(1,2),furnace:110,ambient:null,humidity:71,furanIndex:null},
    {...gasPoint(2,3),furnace:120,ambient:35,humidity:72,furanIndex:20},
    {...gasPoint(100,4),furnace:200,ambient:40,humidity:80,furanIndex:90}
  ];
  const trends=seriesTrends(data,60000);
  assert.deepEqual(trends.map(p=>p.furanTrend),[80,null,20,90]);
  assert.deepEqual(trends.map(p=>p.ambientTrend),[30,null,35,40]);
  const plotted=buildTrendPlot(data);
  assert.equal(plotted.length,5);
  for(const key of Object.keys(plotted[3]).filter(k=>k.endsWith("Trend")))assert.equal(plotted[3][key],null);
  assert.equal(plotted[4].furnaceTrend,200);
  assert.deepEqual(buildTrendPlot([]),[]);
});

test("short gaps are interpolated only for sensor charts and marked as estimates",()=>{
  const raw=[{...gasPoint(0,10),ambient:20,furanIndex:80},{...gasPoint(1,null),ambient:null,furanIndex:null},{...gasPoint(2,30),ambient:24,furanIndex:20}];
  const before=JSON.stringify(raw), plotted=buildTrendPlot(raw);
  assert.equal(plotted[1].coTrend,20);
  assert.equal(plotted[1].ambientTrend,22);
  assert.equal(plotted[1].furanTrend,null);
  assert.ok(plotted[1].estimatedKeys.includes("coTrend"));
  assert.ok(plotted[1].estimatedKeys.includes("ambientTrend"));
  assert.deepEqual(plotted[0].estimatedKeys,[]);
  assert.equal(JSON.stringify(raw),before);
});
test("short time gaps bridge but device boundaries, long gaps and open ends remain empty",()=>{
  const raw=[gasPoint(0,0),gasPoint(1,0),gasPoint(10,90),gasPoint(11,90),gasPoint(12,100,"B"),gasPoint(13,null,"B")];
  const plot=buildTrendPlot(raw);
  assert.equal(plot[2].coTrend,45);
  assert.ok(plot[2].estimatedKeys.includes("coTrend"));
  assert.equal(plot[5].coTrend,null);
  assert.equal(plot.at(-1).coTrend,null);
  assert.equal(buildTrendPlot([gasPoint(0,0),gasPoint(1,0),gasPoint(100,90),gasPoint(101,90)])[2].coTrend,null);
});

test("auto samples survive archive thinning and duplicate heartbeat packets",()=>{
  const sampler=new ArchiveChartSampler();
  for(let i=0;i<3600;i++){
    const cycle=Math.floor(i/60), measuredAt=new Date(1794232800000+cycle*600000).toISOString();
    sampler.add({...gasPoint(i,null),gasSampling:{lastSample:{co:cycle,h2:0,voc:0,sampleCount:20,measuredAt}}});
  }
  const result=sampler.finish();
  assert.equal(result.gasSamples.length,60);
  assert.equal(result.gasSamples.at(-1).co,59);
  assert.ok(result.history.length<=300);
});
test("auto gas chart bridges a successful cycle but not long gaps",async()=>{
  const {buildGasHistoryPlot}=await import("data:text/javascript;base64,"+Buffer.from(plotJs).toString("base64"));
  const samples=[0,600,2400].map((s,i)=>({deviceId:"A",measuredAt:new Date(1794232800000+s*1000).toISOString(),co:i*10,h2:0,voc:0,sampleCount:20}));
  const result=buildGasHistoryPlot([],samples);
  assert.equal(result[1].coTrend,5);
  assert.ok(result[1].estimatedKeys.includes("coTrend"));
  assert.equal(result[3].coTrend,null);
});

test("gas sampling payload is optional and validates completed sample independently",async()=>{
  const src=readFileSync(new URL("../lib/telemetry.ts",import.meta.url),"utf8");
  const js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const {parseTelemetry,completedGasSample}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));
  const measuredAt=new Date(Date.now()-60000).toISOString();
  const body={deviceId:"A",furnace:100,co:42,h2:0,voc:0};
  assert.equal(parseTelemetry(body).co,42);
  const gasSampling={mode:"auto",state:"resting",powerOn:false,combustionActive:true,cycleIntervalSec:600,samplingDurationSec:60,warmupElapsedSec:0,retryCount:0,lastSample:{co:0,h2:2,voc:3,sampleCount:20,measuredAt},nextSampleAt:null};
  const parsed=parseTelemetry({...body,gasSampling});
  assert.equal(parsed.co,null);
  assert.equal(completedGasSample(parsed).co,0);
  assert.equal(parseTelemetry({...body,gasSampling:{...gasSampling,powerOn:true}}),null);
  assert.equal(parseTelemetry({...body,gasSampling:{...gasSampling,lastSample:{...gasSampling.lastSample,co:-1}}}),null);
});

test("raw coverage detects outages independent of 300-point archive thinning",async()=>{
  const {ArchiveCoverage}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));
  const base=1794232800000,sampler=new ArchiveChartSampler();
  for(let i=0;i<2000;i++){
    const ms=base+i*10000+(i>=1000?2400000:0);
    sampler.add({...gasPoint(i,2),receivedAt:new Date(ms).toISOString(),furnace:120,stack:80,ambient:28,humidity:65});
  }
  const out=sampler.finish(),offline=out.gaps.filter(g=>g.kind==="connection");
  assert.equal(offline.length,1);assert.equal(offline[0].from,base+999*10000);assert.equal(offline[0].to,base+1000*10000+2400000);
  assert.ok(offline[0].keys.includes("furanTrend"));assert.ok(out.history.length<=300);
  const normal=new ArchiveCoverage();for(let i=0;i<1000;i++)normal.add({...gasPoint(i,2),furnace:120,stack:80,ambient:28,humidity:65});
  assert.equal(normal.finish().filter(g=>g.kind==="connection").length,0);
});
test("periodic gas sampling is not a data outage; cold furan is a planned pause",async()=>{
  const sampler=new ArchiveChartSampler(),base=1794232800000;
  for(let i=0;i<180;i++){
    const cycle=Math.floor(i/60),at=base+i*10000;
    sampler.add({...gasPoint(i,null),furnace:30,stack:30,ambient:25,humidity:60,gasSampling:{state:"resting",lastSample:{co:0,h2:0,voc:0,sampleCount:20,measuredAt:new Date(base+cycle*600000).toISOString()}}});
  }
  const gaps=sampler.finish().gaps;
  assert.ok(gaps.some(g=>g.kind==="paused"&&g.keys.includes("furanTrend")));
  assert.ok(!gaps.some(g=>g.kind==="missing"&&g.keys.includes("coTrend")));
});
test("chart gap mask inserts null and preserves other channels without changing source",async()=>{
  const {maskPlotGaps,chartGapBands}=await import("data:text/javascript;base64,"+Buffer.from(plotJs).toString("base64"));
  const raw=[{...gasPoint(0,1),furnace:100,stack:50},{...gasPoint(100,2),furnace:110,stack:60}];
  const base=Date.parse(raw[0].receivedAt),end=Date.parse(raw[1].receivedAt);
  const gaps=[{from:base,to:end,kind:"missing",keys:["furnaceTrend"],long:true}];
  const rows=buildTrendPlot(raw,gaps),before=JSON.stringify(rows),masked=maskPlotGaps(rows,gaps,["furnaceTrend","stackTrend"],[base,end]);
  assert.equal(masked[1].furnaceTrend,null);assert.equal(typeof masked[1].stackTrend,"number");
  assert.equal(JSON.stringify(rows),before);assert.equal(chartGapBands(gaps,["furnaceTrend"],[base,end]).length,1);
});

test("optional completed module temperature mean stays separate from live readings",async()=>{
  const src=readFileSync(new URL("../lib/telemetry.ts",import.meta.url),"utf8");
  const js=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const {parseTelemetry,completedGasSample}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));
  const measuredAt=new Date(Date.now()-60000).toISOString();
  const sample={co:1,h2:2,voc:3,sampleCount:20,measuredAt};
  const packet={deviceId:"A",gasModuleC:90,gasSampling:{mode:"auto",state:"resting",powerOn:false,combustionActive:false,cycleIntervalSec:600,samplingDurationSec:60,warmupElapsedSec:0,retryCount:0,lastSample:sample,nextSampleAt:null}};
  assert.equal(completedGasSample(parseTelemetry(packet)).gasModuleC,undefined);
  const updated=parseTelemetry({...packet,gasSampling:{...packet.gasSampling,lastSample:{...sample,gasModuleC:43.25}}});
  assert.equal(updated.gasModuleC,null);
  assert.equal(completedGasSample(updated).gasModuleC,43.25);
  assert.equal(completedGasSample(updated).measuredAt,measuredAt);
  const invalid=parseTelemetry({...packet,gasSampling:{...packet.gasSampling,lastSample:{...sample,gasModuleC:999}}});
  assert.equal(completedGasSample(invalid).co,1);
  assert.equal(completedGasSample(invalid).gasModuleC,undefined);
});

test("strong gas trend reduces alternating spikes, retains positive sustained signal and leaves source unchanged",async()=>{
  const {buildGasHistoryPlot}=await import("data:text/javascript;base64,"+Buffer.from(plotJs).toString("base64"));
  const base=1794232800000;
  const samples=Array.from({length:81},(_,i)=>({deviceId:"A",measuredAt:new Date(base+i*60000).toISOString(),co:i>=20&&i<=60?(i%2?1000:0):0,h2:0,voc:0,sampleCount:20}));
  const before=JSON.stringify(samples),rows=buildGasHistoryPlot([],samples);
  assert.equal(JSON.stringify(samples),before);
  assert.equal(rows[0].coTrend,0);
  assert.ok(rows.every(r=>r.coTrend===null||r.coTrend>=0&&r.coTrend<=1000));
  const middle=rows.filter(r=>r.timeMs>=base+35*60000&&r.timeMs<=base+45*60000);
  assert.ok(middle.every(r=>r.coTrend>350&&r.coTrend<650));
  assert.ok(middle.every(r=>r.estimatedKeys.includes("coTrend")&&r.h2Trend===0));
});
test("strong gas smoothing cannot cross gaps, device or measurement mode changes",async()=>{
  const {buildGasHistoryPlot}=await import("data:text/javascript;base64,"+Buffer.from(plotJs).toString("base64"));
  const base=1794232800000;
  const sample=(i,v,deviceId="A")=>({deviceId,measuredAt:new Date(base+i*60000).toISOString(),co:v,h2:v,voc:v,sampleCount:20});
  const samples=[sample(0,0),sample(1,0),sample(2,0),sample(3,1000),sample(4,1000),sample(5,1000),sample(6,0,"B"),sample(7,0,"B"),sample(8,0,"B")];
  const gap={from:base+2*60000,to:base+3*60000,kind:"connection",keys:["coTrend","h2Trend","vocTrend"],long:false};
  const rows=buildGasHistoryPlot([],samples,[gap]);
  assert.equal(rows.find(r=>r.timeMs===base+2.5*60000).coTrend,null);
  assert.equal(rows.find(r=>r.timeMs===base+5.5*60000).coTrend,null);
  assert.equal(rows.find(r=>r.timeMs===base+2*60000).coTrend,0);
  assert.equal(rows.find(r=>r.timeMs===base+3*60000).coTrend,1000);
  assert.equal(rows.find(r=>r.timeMs===base+6*60000).coTrend,0);
});

const combinedSource=readFileSync(new URL("../lib/combined-history-plot.ts",import.meta.url),"utf8");
const combinedJs=ts.transpileModule(combinedSource,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {laneSegments,laneScale}=await import("data:text/javascript;base64,"+Buffer.from(combinedJs).toString("base64"));
test("combined lanes preserve separate timestamps, nulls and gap boundaries",()=>{
 const rows=[{timeMs:0,coTrend:0},{timeMs:10,coTrend:5},{timeMs:20,coTrend:9},{timeMs:30,coTrend:null},{timeMs:40,coTrend:3}];
 const gaps=[{from:11,to:19,keys:["coTrend"],kind:"connection",long:true}];
 const before=JSON.stringify(rows);
 const result=laneSegments(rows,"coTrend",gaps,[0,40]);
 assert.deepEqual(result.map(s=>s.map(p=>p.time)),[[0,10],[20],[40]]);
 assert.deepEqual(laneSegments(rows,"coTrend",gaps,[10,20]).map(s=>s.map(p=>p.time)),[[10],[20]]);
 assert.equal(JSON.stringify(rows),before);
});
test("combined scales are independent, non-degenerate and include all finite values",()=>{
 assert.deepEqual(laneScale([],"bounded"),[0,100]);
 assert.deepEqual(laneScale([],"gas"),[0,1]);
 for(const [kind,values] of [["temperature",[27,27]],["temperature",[-12,900]],["gas",[0,0]],["gas",[0,65000]],["bounded",[0,100]]]){
  const [a,b]=laneScale([values.map((value,time)=>({time,value}))],kind);
  assert.ok(b>a);assert.ok(values.every(v=>v>=a&&v<=b));
 }
});

test("busy gas archive retains earliest and latest observations across the entire range",async()=>{
 const {MAX_GAS_CHART_POINTS}=await import("data:text/javascript;base64,"+Buffer.from(js).toString("base64"));
 const sampler=new ArchiveChartSampler();
 const base=1794232800000;
 for(let i=0;i<MAX_GAS_CHART_POINTS+1;i++){
  const measuredAt=new Date(base+i*60000).toISOString();
  const row={...gasPoint(i,null),receivedAt:measuredAt,gasSampling:{state:"resting",lastSample:{co:i,h2:0,voc:0,sampleCount:20,measuredAt}}};
  sampler.add(row);sampler.add({...row,receivedAt:new Date(base+i*60000+10000).toISOString()});
 }
 const out=sampler.finish();
 assert.ok(out.gasSamples.length<=MAX_GAS_CHART_POINTS);
 assert.equal(out.gasSamples[0].co,0);
 assert.equal(out.gasSamples.at(-1).co,MAX_GAS_CHART_POINTS);
 assert.ok(out.gasSamples.some(p=>p.co>100&&p.co<1000));
 assert.ok(out.gasSamples.every((p,i)=>i===0||p.measuredAt>out.gasSamples[i-1].measuredAt));
});

test("observed 2393 gas samples retain every original timestamp without thinning",()=>{
 const sampler=new ArchiveChartSampler();
 const base=1794232800000;
 for(let i=0;i<2393;i++){
  const measuredAt=new Date(base+i*60000).toISOString();
  sampler.add({...gasPoint(i,null),receivedAt:measuredAt,gasSampling:{state:"sampling",lastSample:{co:i%1000,h2:0,voc:0,sampleCount:20,measuredAt}}});
 }
 const out=sampler.finish();
 assert.equal(out.gasSamples.length,2393);
 assert.ok(out.gasSamples.every((p,i)=>Date.parse(p.measuredAt)===base+i*60000));
});
