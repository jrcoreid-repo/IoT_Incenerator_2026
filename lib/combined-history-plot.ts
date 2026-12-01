import type { PlotRow } from "./history-plot";
import type { CoverageKey, PlotGap } from "./archive-chart-sampler";
export type PlotCoordinate={time:number;value:number};
export function laneSegments(rows:PlotRow[],key:CoverageKey,gaps:PlotGap[],range:[number,number]):PlotCoordinate[][]{
 const segments:PlotCoordinate[][]=[];let segment:PlotCoordinate[]=[];
 const flush=()=>{if(segment.length)segments.push(segment);segment=[];};
 const relevant=gaps.filter(g=>g.keys.includes(key));
 for(const row of rows){
  const time=row.timeMs,value=row[key];
  if(!Number.isFinite(time)||time<range[0]||time>range[1])continue;
  if(typeof value!=="number"||!Number.isFinite(value)||relevant.some(g=>time>g.from&&time<g.to)){flush();continue;}
  const prev=segment.at(-1);
  if(prev&&(time<=prev.time||relevant.some(g=>g.from<time&&g.to>prev.time)))flush();
  segment.push({time,value});
 }
 flush();return segments;
}
export function laneScale(segments:PlotCoordinate[][],kind:"temperature"|"gas"|"bounded"):[number,number]{
 const values=segments.flatMap(s=>s.map(p=>p.value));
 if(kind==="bounded"&&values.every(v=>v>=0&&v<=100))return [0,100];
 if(!values.length)return kind==="gas"?[0,1]:[0,100];
 let lo=Math.min(...values),hi=Math.max(...values);
 if(kind==="gas"||kind==="bounded"){lo=Math.min(0,lo);hi=Math.max(kind==="bounded"?100:1,hi);}
 const base=Math.max((hi-lo)/4,kind==="gas"?0.25:0.5);
 const magnitude=10**Math.floor(Math.log10(base));
 const step=[1,2,2.5,5,10].map(n=>n*magnitude).find(n=>n>=base)??10*magnitude;
 lo=Math.floor(lo/step)*step;hi=Math.ceil(hi/step)*step;
 if(hi<=lo){lo-=step;hi+=step;}
 return [lo,hi];
}
