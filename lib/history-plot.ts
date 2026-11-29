import type { GasHistoryPoint, Telemetry } from "./telemetry";
import type { PlotGap, CoverageKey } from "./archive-chart-sampler";
const keys = ["co","h2","voc","furnace","stack","ambient","humidity","furanIndex"] as const;
type PlotKey = typeof keys[number];
type PlotPoint = Pick<Telemetry,"receivedAt" | "deviceId"> & Partial<Record<PlotKey,number | null>>;
const valid = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);
export function plotGapLimit(points: PlotPoint[]): number {
  const gaps=points.slice(1).map((p,i)=>Date.parse(p.receivedAt)-Date.parse(points[i].receivedAt)).filter(g=>Number.isFinite(g)&&g>0).sort((a,b)=>a-b);
  const median=gaps.length?(gaps[Math.floor(gaps.length/2)]+gaps[Math.floor((gaps.length-1)/2)])/2:0;
  return Math.max(60_000,2.5*median);
}
export function plotBreak(a: PlotPoint,b: PlotPoint,limit: number): boolean {
  const gap=Date.parse(b.receivedAt)-Date.parse(a.receivedAt);
  return a.deviceId!==b.deviceId || !Number.isFinite(gap) || gap<=0 || gap>limit;
}
// Centered triangular 5-point moving average. Never change source telemetry,
// fill nulls, or smooth across a detected time gap or device boundary.
export function seriesTrends(points: PlotPoint[],limit=plotGapLimit(points),gaps:PlotGap[]=[] ) {
  function smooth(i: number,key: PlotKey): number | null {
    const center=points[i][key];
    if(!valid(center)) return null;
    let sum=3*center,weight=3;
    for(const direction of [-1,1]) for(let step=1;step<=2;step++){
      const j=i+direction*step,neighbor=points[j];
      if(!neighbor || plotBreak(points[Math.min(j,j-direction)],points[Math.max(j,j-direction)],limit)) break;
      const t0=Date.parse(points[Math.min(j,j-direction)].receivedAt),t1=Date.parse(points[Math.max(j,j-direction)].receivedAt);
      if(gaps.some(g=>g.keys.includes((key==="furanIndex"?"furanTrend":key+"Trend") as CoverageKey)&&g.from<t1&&g.to>t0))break;
      const value=neighbor[key];
      if(!valid(value)) break;
      const w=3-step;
      sum+=w*value;weight+=w;
    }
    return sum/weight;
  }
  return points.map((p,i)=>({
    timeMs:Date.parse(p.receivedAt),
    coTrend:smooth(i,"co"),h2Trend:smooth(i,"h2"),vocTrend:smooth(i,"voc"),
    furnaceTrend:smooth(i,"furnace"),stackTrend:smooth(i,"stack"),
    ambientTrend:smooth(i,"ambient"),humidityTrend:smooth(i,"humidity"),
    furanTrend:smooth(i,"furanIndex")
  }));
}

/** Backward-compatible export for the original gas filter tests. */
export const gasTrends = seriesTrends;

const bridgeKeys = ["coTrend","h2Trend","vocTrend","furnaceTrend","stackTrend","ambientTrend","humidityTrend"] as const;
type BridgeKey = typeof bridgeKeys[number] | "furanTrend";
type TrendRow = ReturnType<typeof seriesTrends>[number] & { estimatedKeys: BridgeKey[]; segment: number };

/** Chart-only bounded interpolation between observed endpoints.
 * Never extrapolate, cross devices, or fill a paused furan analysis. */
export function buildTrendPlot(points: PlotPoint[],gaps?:PlotGap[]) {
  const cadence=plotGapLimit(points);
  const limit=gaps?Infinity:cadence;
  const bridgeLimit=gaps?Math.max(180_000,cadence):Math.min(900_000,Math.max(120_000,limit*1.6));
  const trends=seriesTrends(points,limit,gaps);
  const rows: TrendRow[]=[];
  let segment=0;
  for(let i=0;i<trends.length;i++){
    const point=trends[i],prev=trends[i-1];
    const boundary=!!prev && (points[i-1].deviceId!==points[i].deviceId || !Number.isFinite(point.timeMs-prev.timeMs) || point.timeMs<=prev.timeMs);
    if(prev && plotBreak(points[i-1],points[i],limit) && point.timeMs>prev.timeMs){
      rows.push({timeMs:prev.timeMs+(point.timeMs-prev.timeMs)/2,
        coTrend:null,h2Trend:null,vocTrend:null,furnaceTrend:null,stackTrend:null,
        ambientTrend:null,humidityTrend:null,furanTrend:null,estimatedKeys:[],segment:boundary?-1:segment});
    }
    if(boundary) segment++;
    rows.push({...point,estimatedKeys:[],segment});
  }
  const fillKeys:BridgeKey[]=gaps?[...bridgeKeys,"furanTrend"]:[...bridgeKeys];
  for(const key of fillKeys){
    let left=-1;
    for(let right=0;right<rows.length;right++){
      if(!valid(rows[right][key])) continue;
      if(left>=0 && right>left+1){
        const a=rows[left],b=rows[right],duration=b.timeMs-a.timeMs;
        if(a.segment===b.segment && duration>0 && duration<=bridgeLimit && !gaps?.some(g=>g.keys.includes(key)&&g.from<b.timeMs&&g.to>a.timeMs) &&
          rows.slice(left+1,right).every(p=>p.segment===a.segment && p.timeMs>a.timeMs && p.timeMs<b.timeMs)){
          for(let j=left+1;j<right;j++){
            const p=rows[j];
            p[key]=a[key]!+(b[key]!-a[key]!)*(p.timeMs-a.timeMs)/duration;
            p.estimatedKeys.push(key);
          }
        }
      }
      left=right;
    }
  }
  return rows.map(({segment: _segment,...row})=>row);
}

/** Separate sparse completed samples from frequent environmental telemetry. */
export function buildGasHistoryPlot(history: Telemetry[], samples: GasHistoryPoint[],gaps?:PlotGap[]) {
  const legacy=buildTrendPlot(history.filter(p=>!p.gasSampling),gaps).map(p=>({...p,auto:false,deviceId:""}));
  const auto=samples.map(p=>({timeMs:Date.parse(p.measuredAt),coTrend:p.co,h2Trend:p.h2,vocTrend:p.voc,
    furnaceTrend:null,stackTrend:null,ambientTrend:null,humidityTrend:null,furanTrend:null,
    estimatedKeys:[] as BridgeKey[],auto:true,deviceId:p.deviceId}));
  const sorted=[...legacy,...auto].sort((a,b)=>a.timeMs-b.timeMs);
  return sorted.flatMap((p,i)=>{
    const a=sorted[i-1];
    if(!a || p.timeMs<=a.timeMs || (!a.auto&&!p.auto)) return [p];
    const same=a.auto&&p.auto&&a.deviceId===p.deviceId&&p.timeMs-a.timeMs<=900000&&!gaps?.some(g=>g.keys.some(k=>k==="coTrend"||k==="h2Trend"||k==="vocTrend")&&g.from<p.timeMs&&g.to>a.timeMs);
    return [{...p,timeMs:(a.timeMs+p.timeMs)/2,
      coTrend:same?(a.coTrend!+p.coTrend!)/2:null,h2Trend:same?(a.h2Trend!+p.h2Trend!)/2:null,
      vocTrend:same?(a.vocTrend!+p.vocTrend!)/2:null,
      estimatedKeys:same?["coTrend","h2Trend","vocTrend"] as BridgeKey[]:[]},p];
  });
}

export type PlotRow=ReturnType<typeof buildTrendPlot>[number];
/** Insert nulls into actual unavailable intervals, never connect through them.
 * Other channels at a new sentinel are interpolated only between valid neighbors
 * and labeled as estimates. Source rows and CSV remain untouched. */
export function maskPlotGaps(source:PlotRow[],gaps:PlotGap[],keys:CoverageKey[],domain:[number,number]):PlotRow[]{
  const active=gaps.filter(g=>g.keys.some(k=>keys.includes(k))&&g.to>domain[0]&&g.from<domain[1]);
  const empty=(timeMs:number):PlotRow=>({timeMs,coTrend:null,h2Trend:null,vocTrend:null,furnaceTrend:null,stackTrend:null,ambientTrend:null,humidityTrend:null,furanTrend:null,estimatedKeys:[]});
  const sorted=source.filter(p=>p.timeMs>=domain[0]&&p.timeMs<=domain[1]).slice().sort((a,b)=>a.timeMs-b.timeMs);
  const points=new Map(sorted.map(p=>[p.timeMs,{...p,estimatedKeys:[...p.estimatedKeys]}]));
  const times=new Set([domain[0],domain[1],...active.map(g=>(Math.max(domain[0],g.from)+Math.min(domain[1],g.to))/2)]);
  let index=0;
  for(const time of [...times].sort((a,b)=>a-b)){
    if(points.has(time))continue;
    while(index<sorted.length&&sorted[index].timeMs<time)index++;
    const a=sorted[index-1],b=sorted[index],row=empty(time);
    if(a&&b&&b.timeMs>a.timeMs)for(const key of keys){
      if(valid(a[key])&&valid(b[key])&&!active.some(g=>g.keys.includes(key)&&g.from<b.timeMs&&g.to>a.timeMs)){
        row[key]=a[key]!+(b[key]!-a[key]!)*(time-a.timeMs)/(b.timeMs-a.timeMs);row.estimatedKeys.push(key);
      }
    }
    points.set(time,row);
  }
  return [...points.values()].sort((a,b)=>a.timeMs-b.timeMs).map(row=>{
    for(const key of keys)if(active.some(g=>g.keys.includes(key)&&row.timeMs>g.from&&row.timeMs<g.to)){
      row[key]=null;row.estimatedKeys=row.estimatedKeys.filter(k=>k!==key);
    }
    return row;
  });
}
/** Disjoint display bands, prioritizing absent communication, then planned pauses
 * over channel-level missing data. Exact source gaps still mask only affected lines. */
export function chartGapBands(gaps:PlotGap[],keys:CoverageKey[],domain:[number,number]):PlotGap[]{
  const relevant=gaps.filter(g=>g.keys.some(k=>keys.includes(k))&&g.to>domain[0]&&g.from<domain[1]).map(g=>({...g,from:Math.max(domain[0],g.from),to:Math.min(domain[1],g.to)}));
  const events=[...new Set(relevant.flatMap(g=>[g.from,g.to]))].sort((a,b)=>a-b);
  const rank=(g:PlotGap)=>g.kind==="connection"?5:g.kind==="no-record"?4:g.kind==="paused"?3:g.kind==="scheduled"?2:1;
  const result:PlotGap[]=[];
  for(let i=1;i<events.length;i++){
    const from=events[i-1],to=events[i];
    const covering=relevant.filter(g=>g.from<to&&g.to>from).sort((a,b)=>rank(b)-rank(a)||Number(b.long)-Number(a.long));
    const best=covering[0];if(!best)continue;
    const last=result.at(-1);
    if(last&&last.to===from&&last.kind===best.kind&&last.long===best.long)last.to=to;
    else result.push({...best,from,to});
  }
  return result;
}
