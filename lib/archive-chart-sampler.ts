import type { GasHistoryPoint, Telemetry } from "./telemetry";

// Preserve every reading during a short test. After 300 records, thin
// chronologically in a bounded, deterministic single pass (no second Redis scan).
export const MAX_CHART_POINTS = 300;
// Observed alarm-hold operation can yield one completed sample per minute.
// Seven days at that cadence is 10,080 samples. Retain those observations
// before applying the bounded whole-range fallback for unusually dense data.
export const MAX_GAS_CHART_POINTS = 12000;


export const SENSOR_BRIDGE_MS=180_000, GAS_BRIDGE_MS=900_000;
export type CoverageKey="furnaceTrend"|"stackTrend"|"ambientTrend"|"humidityTrend"|"coTrend"|"h2Trend"|"vocTrend"|"furanTrend";
export type GapKind="connection"|"missing"|"paused"|"scheduled"|"no-record";
export type PlotGap={from:number;to:number;kind:GapKind;keys:CoverageKey[];long:boolean};
const ALL:CoverageKey[]=["furnaceTrend","stackTrend","ambientTrend","humidityTrend","coTrend","h2Trend","vocTrend","furanTrend"];
const GAS:CoverageKey[]=["coTrend","h2Trend","vocTrend"];
const finite=(x:unknown):x is number=>typeof x==="number"&&Number.isFinite(x);
type Observation={at:number;auto:boolean;deviceId:string};
type Run={start:number;last:number;kind:GapKind;keys:CoverageKey[]};
/** Read raw chronological rows, not chart stride. No extra archive scan. */
export class ArchiveCoverage {
  private first:number|null=null;
  private last:number|null=null;
  private lastDevice="";
  private firstAuto=false;
  private lastAuto=false;
  private observations=new Map<CoverageKey,Observation>();
  private firstObservations=new Map<CoverageKey,Observation>();
  private gaps:PlotGap[]=[];
  private runs=new Map<string,Run>();
  constructor(private transitionTemp=90){}
  private gap(from:number,to:number,kind:GapKind,keys:CoverageKey[],long=true){
    if(Number.isFinite(from)&&Number.isFinite(to)&&to>from)this.gaps.push({from,to,kind,keys,long});
  }
  private observe(key:CoverageKey,at:number,deviceId:string,auto=false){
    const prev=this.observations.get(key);
    if(!Number.isFinite(at)|| (prev&&at<=prev.at))return;
    const next={at,auto,deviceId};
    if(!this.firstObservations.has(key))this.firstObservations.set(key,next);
    if(prev){
      const limit=prev.auto&&auto?GAS_BRIDGE_MS:SENSOR_BRIDGE_MS;
      if(at-prev.at>limit||prev.deviceId!==deviceId)this.gap(prev.at,at,"missing",[key],at-prev.at>(auto?1_500_000:600_000)||prev.deviceId!==deviceId);
    }
    this.observations.set(key,next);
  }
  private run(id:string,at:number,kind:GapKind|null,keys:CoverageKey[]){
    const old=this.runs.get(id);
    if(old && (old.kind!==kind || at-old.last>SENSOR_BRIDGE_MS)){
      const end=at-old.last>SENSOR_BRIDGE_MS?old.last+10_000:at;
      this.gap(old.start,end,old.kind,old.keys,false);
      this.runs.delete(id);
    }
    if(kind){
      const current=this.runs.get(id);
      if(current)current.last=at;
      else this.runs.set(id,{start:at,last:at,kind,keys});
    }
  }
  add(p:Telemetry){
    const at=Date.parse(p.receivedAt);
    if(!Number.isFinite(at))return;
    const auto=!!p.gasSampling;
    if(this.first===null){this.first=at;this.firstAuto=auto;}
    if(this.last!==null && (at-this.last>SENSOR_BRIDGE_MS||p.deviceId!==this.lastDevice))
      this.gap(this.last,at,"connection",ALL,at-this.last>600_000||p.deviceId!==this.lastDevice);
    this.last=at;this.lastDevice=p.deviceId;this.lastAuto=auto;
    const s=p.sensors;
    const furnace=(!s||s.ebyte.online&&s.ebyte.ch5Connected)&&finite(p.furnace);
    const stack=(!s||s.ebyte.online&&s.ebyte.ch4Connected)&&finite(p.stack);
    const ambient=(!s||s.cwt.online)&&finite(p.ambient);
    const humidity=(!s||s.cwt.online)&&finite(p.humidity);
    if(furnace)this.observe("furnaceTrend",at,p.deviceId);
    if(stack)this.observe("stackTrend",at,p.deviceId);
    if(ambient)this.observe("ambientTrend",at,p.deviceId);
    if(humidity)this.observe("humidityTrend",at,p.deviceId);
    const z=s?.zeh100;
    const validGas=(!z||z.online&&z.dataValid&&!z.warmupLike)&&(!auto||p.gasSampling?.state==="sampling"&&p.gasSampling.powerOn&&!!z);
    const sample=p.gasSampling?.lastSample;
    if(auto && sample){
      const measured=Date.parse(sample.measuredAt);
      for(const key of ["co","h2","voc"] as const)if(finite(sample[key]))this.observe((key+"Trend") as CoverageKey,measured,p.deviceId,true);
    }else if(!auto&&validGas){
      for(const key of ["co","h2","voc"] as const)if(finite(p[key]))this.observe((key+"Trend") as CoverageKey,at,p.deviceId);
    }
    const idle=furnace && p.furnace!<this.transitionTemp;
    const furanValid=furnace&&!idle&&validGas&&finite(p.co)&&finite(p.voc);
    const scheduled=auto && ["standby","resting","warming_up"].includes(p.gasSampling!.state);
    if(furanValid||idle||scheduled&&furnace)this.observe("furanTrend",at,p.deviceId);
    this.run("furan",at,idle?"paused":furnace&&scheduled?"scheduled":null,["furanTrend"]);
    this.run("gas-standby",at,p.gasSampling?.state==="standby"?"scheduled":null,GAS);
  }
  finish(fromMs?:number,toMs?:number):PlotGap[]{
    const from=fromMs??this.first, to=toMs??this.last;
    if(from===null||to===null||to<=from)return [];
    const out=[...this.gaps];
    const add=(start:number,end:number,kind:GapKind,keys:CoverageKey[],long=true)=>{
      if(end>start)out.push({from:start,to:end,kind,keys,long});
    };
    if(this.first===null||this.last===null)return [{from,to,kind:"no-record",keys:ALL,long:true}];
    if(this.first-from>SENSOR_BRIDGE_MS)add(from,this.first,"no-record",ALL);
    if(to-this.last>SENSOR_BRIDGE_MS)add(this.last,to,"no-record",ALL);
    for(const run of this.runs.values())add(run.start,Math.min(to,run.last+10_000),run.kind,run.keys,false);
    for(const key of ALL){
      const isGas=GAS.includes(key), first=this.firstObservations.get(key), last=this.observations.get(key);
      const start=this.first,end=this.last;
      const leadingLimit=isGas&&this.firstAuto?GAS_BRIDGE_MS:SENSOR_BRIDGE_MS;
      const trailingLimit=isGas&&this.lastAuto?GAS_BRIDGE_MS:SENSOR_BRIDGE_MS;
      if(!first){if(end-start>leadingLimit)add(start,end,"missing",[key],true);continue;}
      if(first.at-start>leadingLimit)add(start,first.at,"missing",[key],first.at-start>(isGas&&this.firstAuto?1_500_000:600_000));
      if(last&&end-last.at>trailingLimit)add(last.at,end,"missing",[key],end-last.at>(isGas&&this.lastAuto?1_500_000:600_000));
    }
    // Clip inherited sample timestamps to the requested time range.
    return out.map(g=>({...g,from:Math.max(from,g.from),to:Math.min(to,g.to)})).filter(g=>g.to>g.from);
  }
}

type IndexedReading = { index: number; reading: Telemetry };
export class ArchiveChartSampler {
  private points: IndexedReading[] = [];
  private stride = 1;
  private count = 0;
  private latest: IndexedReading | null = null;
  private gasSamples:{index:number;sample:GasHistoryPoint}[]=[];
  private gasCount=0;
  private gasStride=1;
  private gasLatest:{index:number;sample:GasHistoryPoint}|null=null;
  private gasLast=new Map<string,string>();
  private coverage:ArchiveCoverage;
  constructor(transitionTemp=90){this.coverage=new ArchiveCoverage(transitionTemp);}

  add(reading: Telemetry) {
    this.coverage.add(reading);
    const entry: IndexedReading = { index: this.count++, reading };
    this.latest = entry;
    const sample=reading.gasSampling?.lastSample;
    if(sample && sample.measuredAt>(this.gasLast.get(reading.deviceId)??"")){
      this.gasLast.set(reading.deviceId,sample.measuredAt);
      // Preserve chronological coverage across the whole selected range.
      // Never evict the oldest part of a busy recording to retain only the tail.
      const entry={index:this.gasCount++,sample:{...sample,deviceId:reading.deviceId}};
      this.gasLatest=entry;
      if(entry.index%this.gasStride===0)this.gasSamples.push(entry);
      if(this.gasSamples.length>MAX_GAS_CHART_POINTS){
        this.gasStride*=2;
        this.gasSamples=this.gasSamples.filter(p=>p.index%this.gasStride===0);
      }
    }
    if (entry.index % this.stride === 0) this.points.push(entry);
    if (this.points.length > MAX_CHART_POINTS) {
      this.stride *= 2;
      this.points = this.points.filter(point => point.index % this.stride === 0);
    }
  }

  finish(fromMs?:number,toMs?:number) {
    const result = [...this.points];
    const last = this.latest;
    // Include the newest reading, even when downsampling long histories.
    if (last && result[result.length - 1]?.index !== last.index) {
      if (result.length >= MAX_CHART_POINTS) result.pop();
      result.push(last);
    }
    const gas=[...this.gasSamples];
    if(this.gasLatest&&gas.at(-1)?.index!==this.gasLatest.index){
      if(gas.length>=MAX_GAS_CHART_POINTS)gas.pop();
      gas.push(this.gasLatest);
    }
    return {
      history: result.map(point => point.reading),
      gasSamples: gas.map(p=>p.sample),
      gaps:this.coverage.finish(fromMs,toMs),
      total: this.count,
      // Spacing is an approximate sampling stride, not a fixed time bucket.
      chartBucketSeconds: this.stride * 10,
      sampled: this.stride > 1
    };
  }
}
