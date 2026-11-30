"use client";
import {useState,type FormEvent} from "react";
import {ArrowLeft,Lock,Mail,ShieldCheck} from "lucide-react";
import styles from "./jraiot-control-panel.module.css";
export default function EngineeringLogin({configured}:{configured:boolean}){
 const [id,setId]=useState(""),[password,setPassword]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("");
 async function unlock(e:FormEvent<HTMLFormElement>){
  e.preventDefault();if(busy||!configured)return;setBusy(true);setError("");
  try{const r=await fetch("/api/jraiot/engineering",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id,password}),signal:AbortSignal.timeout(12000)});const d=await r.json();
   if(r.ok){window.location.replace("/admin/control-panel");return;}
   setError(d.message??"Autentikasi gagal.");
  }catch{setError("Koneksi ke server terganggu. Coba lagi.");}
  finally{setPassword("");setBusy(false);}
 }
 return <main className={styles.console+" "+styles.engineeringPage}><section className={styles.engineeringCard} aria-labelledby="engineering-title">
  <div className={styles.hazardStripe} aria-hidden="true"/>
  <div className={styles.engineeringInner}>
   <a href="/admin" className={styles.back}><ArrowLeft size={16}/> Kembali ke Dashboard</a>
   <div className={styles.engineeringBrand}><img src="/jrcore-logo.png" width={82} height={81} alt="JRCORE"/><p className={styles.eyebrow}>JR-CORE LAB · RESTRICTED ACCESS</p><h1 id="engineering-title">JRAIoT <span>Engineering Access</span></h1><p>Device Console · Authorized personnel only</p></div>
   <div className={styles.engineeringWarning}><Lock size={18}/><div><strong>AREA KONTROL SENSITIF</strong><p>Akses ini khusus engineer JRCORE. Perubahan output dan firmware dapat memengaruhi operasi perangkat di lapangan.</p></div></div>
   <form onSubmit={unlock} className={styles.engineeringForm}>
    <label>Engineering ID<input required autoComplete="username" maxLength={64} value={id} onChange={e=>setId(e.target.value)} disabled={!configured||busy}/></label>
    <label>Engineering Password<input type="password" required autoComplete="current-password" maxLength={128} value={password} onChange={e=>setPassword(e.target.value)} disabled={!configured||busy}/></label>
    {(!configured||error)&&<p className={styles.engineeringError} role="alert">{error||"Akses engineering belum dikonfigurasi. Hubungi JRCORE."}</p>}
    <button type="submit" disabled={!configured||busy||!id||!password}><ShieldCheck size={18}/>{busy?"AUTHENTICATING…":"AUTHENTICATE & UNLOCK"}</button>
   </form>
   <div className={styles.engineeringHelp}><Mail size={19}/><div><strong>Butuh bantuan perangkat?</strong><p>Untuk kendala, permintaan perubahan kontrol, atau firmware, silakan hubungi engineer JRCORE. Jangan mengubah perangkat tanpa koordinasi.</p><a href="mailto:jrcore.sercvice@gmail.com">jrcore.sercvice@gmail.com</a></div></div>
   <p className={styles.engineeringFooter}>Session max. 15 menit · Akses dilindungi server · JRCORE</p>
  </div><div className={styles.hazardStripe} aria-hidden="true"/>
 </section></main>;
}
