"use client";
import { useMemo } from "react";
import { CartesianGrid,Legend,Line,LineChart,ReferenceArea,ResponsiveContainer,Tooltip,XAxis,YAxis } from "recharts";
import { chartGapBands,maskPlotGaps,type PlotRow } from "@/lib/history-plot";
import type { CoverageKey,PlotGap } from "@/lib/archive-chart-sampler";
type Series={key:CoverageKey;name:string;color:string;unit:string};
const SERIES:Record<CoverageKey,Series>={
  furnaceTrend:{key:"furnaceTrend",name:"Tungku",color:"#e06416",unit:" °C"},
  stackTrend:{key:"stackTrend",name:"Cerobong",color:"#b67a00",unit:" °C"},
  ambientTrend:{key:"ambientTrend",name:"Suhu udara",color:"#0088ad",unit:" °C"},
  humidityTrend:{key:"humidityTrend",name:"Kelembapan",color:"#2563eb",unit:" %"},
  coTrend:{key:"coTrend",name:"CO",color:"#c52d64",unit:" ppm"},
  h2Trend:{key:"h2Trend",name:"H₂",color:"#008a75",unit:" ppm"},
  vocTrend:{key:"vocTrend",name:"VOC",color:"#793bd1",unit:" ppm"},
  furanTrend:{key:"furanTrend",name:"Indeks proses",color:"#743dca",unit:""}
};
const LABEL:Record<PlotGap["kind"],string>={connection:"Data alat terputus",missing:"Data sensor belum tersedia",paused:"Analisis dijeda · tungku belum panas",scheduled:"Menunggu jadwal pengukuran", "no-record":"Tidak ada rekaman pada periode ini"};
function color(g:PlotGap){return g.kind==="paused"||g.kind==="scheduled"?"#64748b":g.kind==="connection"||g.kind==="no-record"||g.long?"#dc2626":"#d97706";}
function bandLabel(g:PlotGap){return LABEL[g.kind];}
function tick(t:number){const date=new Date(t);return date.toLocaleDateString("id-ID",{day:"2-digit",month:"2-digit",timeZone:"Asia/Jakarta"})+" "+date.toLocaleTimeString("id-ID",{hour:"2-digit",minute:"2-digit",hour12:false,timeZone:"Asia/Jakarta"});}
function full(t:number){return new Date(t).toLocaleString("id-ID",{dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Jakarta"})+" WIB";}
export function TelemetryTrendChart({data,gaps,keys,range,live=false,yMax}:{
  data:PlotRow[];gaps:PlotGap[];keys:CoverageKey[];range:[number,number];live?:boolean;yMax?:number;
}){
  const gasOnly=keys.every(k=>k==="coTrend"||k==="h2Trend"||k==="vocTrend");
  const domain:[number,number]=range[1]>range[0]?range:[range[0]-5000,range[0]+5000];
  const rows=useMemo(()=>maskPlotGaps(data,gaps,keys,domain),[data,gaps,keys,domain[0],domain[1]]);
  const bands=useMemo(()=>chartGapBands(gaps,keys,domain),[gaps,keys,domain[0],domain[1]]);
  const labels=[...new Map(bands.map(g=>[bandLabel(g)+color(g),g])).values()];
  // Recharts does not draw a line for a singleton between null gaps.
  // Show those genuine observations even when the full chart has many points.
  const isolated=useMemo(()=>Object.fromEntries(keys.map(k=>[k,new Set(rows.filter((p,i)=>
    typeof p[k]==="number"&&Number.isFinite(p[k])&&typeof rows[i-1]?.[k]!=="number"&&typeof rows[i+1]?.[k]!=="number"
  ).map(p=>p.timeMs))])),[keys,rows]);
  return <>
    <div className={"chart-wrap "+(live?"":"history-chart")}>
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={rows} margin={{top:9,right:16,left:0,bottom:8}}>
          <CartesianGrid stroke="#d2dfeb" strokeDasharray="3 5" vertical={false}/>
          <XAxis type="number" dataKey="timeMs" domain={domain} allowDataOverflow tickCount={4} interval="preserveStartEnd" minTickGap={20} tickFormatter={tick} tickMargin={10} padding={{left:8,right:18}} tick={{fontSize:10,fill:"#465c73"}}/>
          <YAxis width={44} domain={yMax===undefined?["auto","auto"]:[0,yMax]} tick={{fontSize:11,fill:"#465c73"}}/>
          {bands.map((g,i)=><ReferenceArea key={i} x1={g.from} x2={g.to} fill={color(g)} fillOpacity={g.kind==="paused"||g.kind==="scheduled" ? .12 : .16} stroke={color(g)} strokeOpacity={.32} ifOverflow="hidden"/>)}
          <Tooltip filterNull={false} labelFormatter={value=>{
            const at=Number(value);const band=bands.find(g=>at>g.from&&at<g.to);return full(at)+(band?" · "+bandLabel(band):"");
          }} formatter={(value,_name,item)=>{
            if(typeof value!=="number"||!Number.isFinite(value))return "Tidak tersedia";
            const estimated=(item.payload as PlotRow|undefined)?.estimatedKeys?.includes(item.dataKey as CoverageKey);
            return value.toLocaleString("id-ID",{maximumFractionDigits:gasOnly?0:1})+(gasOnly?" (tren)":estimated?" (perkiraan)":"");
          }}/>
          <Legend iconType="plainline" wrapperStyle={{fontSize:12,paddingTop:8}}/>
          {keys.map(k=>{const s=SERIES[k];return <Line key={k} type="monotone" dataKey={k} name={s.name} stroke={s.color} unit={s.unit} strokeWidth={2.7} dot={({cx,cy,payload,index}: {cx?:number;cy?:number;payload?:PlotRow;index?:number})=>{const show=payload&&isolated[k]?.has(payload.timeMs)&&Number.isFinite(cx)&&Number.isFinite(cy);return <circle key={index} cx={cx??0} cy={cy??0} r={show?3.5:0} fill={s.color} stroke="#fff" strokeWidth={show?1:0}/>;}} connectNulls={false} isAnimationActive={false}/>;})}
        </LineChart>
      </ResponsiveContainer>
    </div>
    {labels.length>0&&<div className="telemetry-gap-legend" aria-label="Keterangan area grafik">{labels.map(g=><span key={bandLabel(g)+color(g)}><i style={{background:color(g)}}/>{bandLabel(g)}</span>)}</div>}
    <p className="telemetry-chart-note">{gasOnly?"Kurva tren dihaluskan kuat; puncak sesaat dapat lebih tinggi dan waktu kejadian dapat tampak melebar. Bukan nilai pengukuran aktual atau dasar alarm. Lihat CSV untuk rekaman asli.":"Garis halus dan sambungan pendek adalah perkiraan tren; area berwarna menandai periode tanpa data atau analisis. Rekaman CSV tetap asli."}</p>
  </>;
}
