"use client";
import {useEffect,useState} from "react";
type Remote={enabled:boolean;device?:string;state?:{boot:string;ack:string;result:string;mode:string;power:boolean;offAllowed:boolean;seenAt:number}|null;last?:{id:string;boot:string;action:string;expiry:number}|null};
export default function JraiotMaintenance(){
 const [data,setData]=useState<Remote|null>(null),[password,setPassword]=useState(""),[busy,setBusy]=useState(false),[message,setMessage]=useState(""),[file,setFile]=useState<File|null>(null);
 useEffect(()=>{let active=true;async function load(){try{const r=await fetch("/api/jraiot/admin",{cache:"no-store"});const d=r.ok?await r.json():null;if(active)setData(d);}catch{if(active)setData(null);}}void load();const timer=setInterval(load,5000);return()=>{active=false;clearInterval(timer);};},[]);
 const state=data?.state, last=data?.last;
 const online=!!state&&Date.now()-state.seenAt<=45000;
 const waiting=!!last&&last.boot===state?.boot&&last.id!==state?.ack&&last.expiry*1000>Date.now();
 async function send(action:string){if(!password||busy||!online)return;setBusy(true);setMessage("");try{const r=await fetch("/api/jraiot/admin",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action,password})});const d=await r.json();setMessage(r.ok?"Perintah dikirim ke antrean; tunggu konfirmasi alat.":d.message??"Perintah ditolak.");}catch{setMessage("Hasil permintaan belum diketahui; periksa status.");}finally{setBusy(false);setPassword("");}}
 return <div className="panel full-span settings-panel"><div className="panel-heading"><div><p className="section-kicker">Khusus Admin</p><h2>JRAIoT Remote Management</h2></div></div>
 <p className="muted">{data?.enabled?online?"Kanal kontrol terhubung":"Menunggu firmware JRAIoT v1.1.1": "Kanal kontrol belum aktif atau tidak dapat dibaca."} · {data?.device??"—"}</p>
 <div className="device-table"><div className="device-table-row"><strong>Mode</strong><span>{online?state?.mode:"—"}</span><span>{online?(state?.power?"Perintah ON":"Perintah OFF"):"—"}</span><span>Tanpa umpan balik tegangan</span></div><div className="device-table-row"><strong>Perintah terakhir</strong><span>{last?.action??"—"}</span><span>{last?(last.boot===state?.boot&&last.id===state?.ack?state?.result:waiting?"Menunggu konfirmasi":"Tidak terkonfirmasi"):"—"}</span><span>{last?.id.slice(0,8)??"—"}</span></div></div>
 <label>Konfirmasi kata sandi Admin<input type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)}/></label>
 <div className="settings-actions">{[["auto","AUTO"],["on","FORCE ON · 5 menit"],["off","FORCE OFF · 60 detik"],["restart","Restart Winsen · 10 detik"]].map(([a,label])=><button key={a} type="button" className={a==="on"?"primary-button":"secondary-button"} disabled={busy||waiting||!online||!password||((a==="off"||a==="restart")&&!state?.offAllowed)} onClick={()=>void send(a)}>{label}</button>)}</div>
 <p className="muted">{message||"OFF/restart memerlukan izin commissioning lokal dan kondisi aman. Perintah terbatas waktu; komunikasi internet tidak mengendalikan sampling lokal."}</p>
 <hr/><h3>Firmware Management · OTA riset</h3><p className="muted">Pilih file .bin untuk pemeriksaan nama dan ukuran lokal. Upload ke perangkat dan instalasi dinonaktifkan sampai verifikasi tanda tangan dan rollback diuji.</p>
 <input type="file" accept=".bin,application/octet-stream" onChange={e=>setFile(e.target.files?.[0]??null)}/>
 {file&&<p>{file.name} · {Math.round(file.size/1024)} KiB</p>}<button type="button" className="secondary-button" disabled>Upload / Install firmware (belum aktif)</button></div>;
}
