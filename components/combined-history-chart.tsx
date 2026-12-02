"use client";
import {useMemo,useRef,useState} from "react";
import {Download} from "lucide-react";
import {chartGapBands,maskPlotGaps,type PlotRow} from "@/lib/history-plot";
import {laneSegments,laneScale} from "@/lib/combined-history-plot";
import type {CoverageKey,PlotGap} from "@/lib/archive-chart-sampler";
const SERIES:{key:CoverageKey;label:string;unit:string;color:string;kind:"temperature"|"gas"|"bounded"}[]=[
 {key:"furnaceTrend",label:"Suhu tungku",unit:"°C",color:"#e06416",kind:"temperature"},
 {key:"stackTrend",label:"Suhu cerobong",unit:"°C",color:"#b67a00",kind:"temperature"},
 {key:"ambientTrend",label:"Suhu udara",unit:"°C",color:"#0088ad",kind:"temperature"},
 {key:"humidityTrend",label:"Kelembapan",unit:"% RH",color:"#2563eb",kind:"bounded"},
 {key:"coTrend",label:"CO",unit:"ppm",color:"#c52d64",kind:"gas"},
 {key:"h2Trend",label:"H₂",unit:"ppm",color:"#008a75",kind:"gas"},
 {key:"vocTrend",label:"VOC",unit:"ppm",color:"#793bd1",kind:"gas"},
 {key:"furanTrend",label:"Indeks risiko furan",unit:"0–100",color:"#743dca",kind:"bounded"}
];
const W=1200,LEFT=202,RIGHT=1164,TOP=116,LANE=132,PLOT=94,BOTTOM=TOP+SERIES.length*LANE,H=BOTTOM+136;
const fmt=(v:number)=>v.toLocaleString("id-ID",{maximumFractionDigits:2});
const time=(v:number)=>new Date(v).toLocaleString("id-ID",{day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit",hour12:false,timeZone:"Asia/Jakarta"});
const full=(v:number)=>new Date(v).toLocaleString("id-ID",{dateStyle:"medium",timeStyle:"medium",timeZone:"Asia/Jakarta"});
const gapColor=(g:PlotGap)=>g.kind==="paused"||g.kind==="scheduled"?"#64748b":g.kind==="connection"||g.kind==="no-record"||g.long?"#dc2626":"#d97706";
const LEGEND=[["#dc2626","Offline / tanpa rekaman / gap panjang"],["#d97706","Data sensor belum tersedia"],["#64748b","Sampling terjadwal / analisis dijeda"]];
export function CombinedHistoryChart({data,gasData,gaps,range,disabled=false}:{data:PlotRow[];gasData:PlotRow[];gaps:PlotGap[];range:[number,number];disabled?:boolean}){
 const ref=useRef<SVGSVGElement>(null);
 const [cursor,setCursor]=useState<number|null>(null);
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState("");
 const start=range[0],end=range[1]>start?range[1]:start+10000;
 const x=(t:number)=>LEFT+(t-start)/(end-start)*(RIGHT-LEFT);
 const ticks=Array.from({length:5},(_,i)=>start+(end-start)*i/4);
 const lanes=useMemo(()=>SERIES.map(s=>{
  const domain:[number,number]=[start,end];
  const rows=maskPlotGaps(s.kind==="gas"?gasData:data,gaps,[s.key],domain);
  const segments=laneSegments(rows,s.key,gaps,domain);
  return {...s,segments,bands:chartGapBands(gaps,[s.key],domain),scale:laneScale(segments,s.kind)};
 }),[data,gasData,gaps,start,end]);
 async function download(){
  if(!ref.current||busy||disabled)return;
  setBusy(true);setError("");
  let downloadUrl="";
  try{
   const svg=ref.current.cloneNode(true) as SVGSVGElement;
   svg.querySelectorAll("[data-interaction]").forEach(n=>n.remove());
   svg.setAttribute("xmlns","http://www.w3.org/2000/svg");
   svg.setAttribute("width",String(W));svg.setAttribute("height",String(H));
   const source=new XMLSerializer().serializeToString(svg);
   // Existing production CSP permits data: images; no blob: img-src exception needed.
   const sourceUrl="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(source);
   const img=new Image();
   await new Promise<void>((resolve,reject)=>{img.onload=()=>resolve();img.onerror=()=>reject(new Error("Grafik tidak dapat dirender."));img.src=sourceUrl;});
   const canvas=document.createElement("canvas");canvas.width=W*2;canvas.height=H*2;
   const ctx=canvas.getContext("2d");if(!ctx)throw new Error("Canvas tidak tersedia.");
   ctx.fillStyle="#fff";ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0,canvas.width,canvas.height);
   const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error("PNG gagal dibuat.")),"image/png"));
   downloadUrl=URL.createObjectURL(blob);
   const a=document.createElement("a");a.href=downloadUrl;
   const date=(v:number)=>new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Jakarta",year:"numeric",month:"2-digit",day:"2-digit"}).format(v);
   a.download="ADI-Smart-Incinerator-grafik-"+date(start)+"-"+date(end)+".png";
   document.body.appendChild(a);a.click();a.remove();
   const savedUrl=downloadUrl;window.setTimeout(()=>URL.revokeObjectURL(savedUrl),30000);downloadUrl="";
  }catch(e){setError(e instanceof Error?e.message:"Gagal mengunduh PNG.");}
  finally{if(downloadUrl)URL.revokeObjectURL(downloadUrl);setBusy(false);}
 }
 return <div className="combined-history">
  <div className="combined-toolbar"><p className="muted">8 parameter · Satu garis waktu (WIB) · Skala Y terpisah · Geser grafik pada layar kecil.</p><button className="primary-button archive-action" type="button" onClick={()=>void download()} disabled={busy||disabled}><Download size={16}/>{busy?"Menyusun PNG...":"Unduh grafik PNG"}</button></div>
  {error&&<p role="alert" className="user-feedback user-feedback-error">{error}</p>}
  {disabled&&<p className="muted">Ekspor dijeda sampai riwayat berhasil dimuat untuk rentang yang dipilih.</p>}
  <div className="combined-scroll">
  <svg ref={ref} viewBox={`0 0 ${W} ${H}`} width={W} height={H} role="img" aria-label="Delapan grafik tren dengan skala masing-masing dan sumbu waktu bersama"
   onPointerMove={e=>{const r=e.currentTarget.getBoundingClientRect();const v=(e.clientX-r.left)/r.width*W;setCursor(v>=LEFT&&v<=RIGHT?start+(v-LEFT)/(RIGHT-LEFT)*(end-start):null);}}
   onPointerLeave={()=>setCursor(null)} fontFamily="Arial, sans-serif" fill="#22352b">
   <rect width={W} height={H} fill="#fff"/>
   <rect x={24} y={20} width={7} height={64} rx={3} fill="#6ab607"/>
   <text x={43} y={38} fontSize={13} fontWeight="700" fill="#477c15">AHMAD DAHLAN IoT INCINERATOR SYSTEM · JRAIoT</text>
   <text x={43} y={65} fontSize={25} fontWeight="700">Ringkasan Semua Grafik</text>
   <text x={43} y={86} fontSize={13} fill="#51645a">{full(start)} – {full(end)} WIB</text>
   <text x={RIGHT} y={86} textAnchor="end" fontSize={12} fill="#51645a">Tren riwayat · Skala Y independen</text>
   {lanes.map((lane,i)=>{
    const top=TOP+i*LANE,base=top+PLOT,[min,max]=lane.scale;
    const y=(v:number)=>base-(v-min)/(max-min)*PLOT;
    return <g key={lane.key}>
     <rect x={LEFT} y={top} width={RIGHT-LEFT} height={PLOT} rx={3} fill={i%2===0?"#f5f9f3":"#f8fafc"} stroke="#dce5dd"/>
     {lane.bands.map((g,j)=><rect key={j} x={x(g.from)} y={top} width={Math.max(0,x(g.to)-x(g.from))} height={PLOT} fill={gapColor(g)} opacity={g.kind==="paused"||g.kind==="scheduled" ? .13 : .19}/>)}
     {ticks.map((t,j)=><line key={j} x1={x(t)} x2={x(t)} y1={top} y2={base} stroke="#c7d4cb" strokeDasharray="3 5"/>)}
     {[min,(min+max)/2,max].map((v,j)=><g key={j}><line x1={LEFT} x2={RIGHT} y1={y(v)} y2={y(v)} stroke="#d4dfd6" strokeDasharray="3 5"/><text x={LEFT-11} y={y(v)+4} fontSize={11} textAnchor="end" fill="#506358">{fmt(v)}</text></g>)}
     <rect x={24} y={top+7} width={5} height={35} rx={2} fill={lane.color}/>
     <text x={37} y={top+20} fontSize={13} fontWeight="700" fill={lane.color}>{lane.label}</text>
     <text x={37} y={top+38} fontSize={12} fill="#51645a">{lane.unit}{lane.kind==="gas"?" · tren":""}</text>
     {lane.segments.map((seg,j)=>seg.length===1?<circle key={j} cx={x(seg[0].time)} cy={y(seg[0].value)} r={3.4} fill={lane.color}/>:<path key={j} d={seg.map((p,k)=>(k?"L":"M")+x(p.time).toFixed(2)+" "+y(p.value).toFixed(2)).join(" ")} fill="none" stroke={lane.color} strokeWidth={2.5} strokeLinejoin="round" strokeLinecap="round"/>)}
     {!lane.segments.length&&<text x={(LEFT+RIGHT)/2} y={top+PLOT/2+4} textAnchor="middle" fontSize={13} fill="#596b61">Tidak ada data pada rentang ini</text>}
    </g>;
   })}
   {ticks.map((t,i)=><text key={i} x={x(t)} y={BOTTOM+3} textAnchor={i===0?"start":i===4?"end":"middle"} fontSize={12} fill="#51645a">{time(t)}</text>)}
   <text x={(LEFT+RIGHT)/2} y={BOTTOM+25} fontSize={13} textAnchor="middle" fontWeight="700">Waktu (WIB)</text>
   {LEGEND.map(([color,label],i)=><g key={label}><rect x={24+i*390} y={BOTTOM+43} width={14} height={14} rx={2} fill={color} opacity={.65}/><text x={45+i*390} y={BOTTOM+54} fontSize={12}>{label}</text></g>)}
   <text x={24} y={BOTTOM+80} fontSize={12} fill="#51645a">Kurva merupakan tren yang dihaluskan; puncak gas dapat lebih tinggi dan waktu kejadian dapat melebar. CSV berisi rekaman asli.</text>
   <text x={24} y={BOTTOM+99} fontSize={12} fill="#51645a">Indeks furan adalah prediksi JrAI Model, bukan pengukuran kadar furan. Grafik bukan dasar alarm keselamatan.</text>
   <text x={24} y={BOTTOM+119} fontSize={11} fill="#51645a">Universitas Ahmad Dahlan · ADI Smart Incinerator</text>
   {cursor!==null&&cursor>=start&&cursor<=end&&<g data-interaction="true" pointerEvents="none"><line x1={x(cursor)} x2={x(cursor)} y1={TOP-5} y2={BOTTOM-38} stroke="#263b2b" strokeWidth={1.5} strokeDasharray="5 4"/><rect x={Math.min(RIGHT-170,Math.max(LEFT,x(cursor)-85))} y={TOP-28} width={170} height={22} rx={5} fill="#203728"/><text x={Math.min(RIGHT-85,Math.max(LEFT+85,x(cursor)))} y={TOP-13} fontSize={11} textAnchor="middle" fill="white">{time(cursor)} WIB</text></g>}
  </svg></div>
 </div>;
}
