import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { currentSession } from "@/lib/current-session";
import { trustedAuthRequest } from "@/lib/request-security";
import { consumeLoginAttempt, clearAccountLoginAttempts } from "@/lib/login-rate-limit";
import { redisCommand } from "@/lib/redis-command";
import { isTelemetry, type Telemetry } from "@/lib/telemetry";
import { currentEngineeringGrant,verifyEngineeringPassword } from "@/lib/jraiot-engineering";
import { remoteConfig,keys,headers,readJson,issueScript,type Command,type Status } from "@/lib/jraiot-remote";
export const runtime="nodejs";
export const dynamic="force-dynamic";
const reply=(message:string,status:number)=>NextResponse.json({message},{status,headers});
export async function GET(){
  try{
    const session=await currentSession();
    if(!await currentEngineeringGrant(session))return reply("Akses engineering diperlukan.",403);
    const cfg=remoteConfig();
    const device=cfg?.device??process.env.JRAIOT_REMOTE_DEVICE_ID??"JRAIoT-vw110-01";
    const records=await redisCommand(["LRANGE","adi:telemetry:history",0,119]);
    const telemetry:Telemetry[]=[];
    if(Array.isArray(records))for(const raw of records){try{const v=JSON.parse(String(raw));if(isTelemetry(v)&&v.deviceId===device)telemetry.push(v);if(telemetry.length===2)break;}catch{}}
    const latest=telemetry[0]??null,previous=telemetry[1]??null;
    const telemetryIntervalMs=latest&&previous?Math.max(0,Date.parse(latest.receivedAt)-Date.parse(previous.receivedAt)):null;
    if(!cfg)return NextResponse.json({enabled:false,device,latest,telemetryIntervalMs,serverAt:Date.now()},{headers});
    const k=keys(cfg.device),state=await readJson<Status>(k.status),last=await readJson<Command>(k.last);
    const entries=await redisCommand(["LRANGE",k.audit,0,19]);
    const audit:Command[]=[];
    if(Array.isArray(entries))for(const raw of entries){try{const c=JSON.parse(String(raw));if(typeof c.id==="string"&&/^[a-f0-9]{32}$/.test(c.id)&&["auto","on","off","restart"].includes(c.action)&&Number.isFinite(c.issuedAt))audit.push(c);}catch{}}
    return NextResponse.json({enabled:true,device,state,last,latest,telemetryIntervalMs,audit,serverAt:Date.now()},{headers});
  }catch{return reply("Diagnostik tidak tersedia.",503);}
}
export async function POST(request:Request){
  if(!trustedAuthRequest(request))return reply("Permintaan ditolak.",403);
  try{
    const session=await currentSession();
    const grant=await currentEngineeringGrant(session);
    if(!grant||!session)return reply("Akses engineering diperlukan.",403);
    const cfg=remoteConfig();if(!cfg)return reply("Remote belum diaktifkan.",503);
    if(!request.headers.get("content-type")?.startsWith("application/json"))return reply("Gunakan JSON.",415);
    if(Number(request.headers.get("content-length")??0)>1024)return reply("Terlalu besar.",413);
    const raw=await request.text();if(raw.length>1024)return reply("Terlalu besar.",413);
    const b=JSON.parse(raw);
    if(!b||typeof b.password!=="string"||b.password.length>512||!["auto","on","off","restart"].includes(b.action))return reply("Perintah tidak valid.",400);
    const allowed=await consumeLoginAttempt("jraiot-engineering-command:"+grant.engineer,request);
    if(!allowed.allowed)return reply("Terlalu banyak percobaan.",429);
    if(!await verifyEngineeringPassword(grant.engineer,b.password))return reply("Kata sandi engineering salah.",401);
    await clearAccountLoginAttempts("jraiot-engineering-command:"+grant.engineer);
    if(!await currentEngineeringGrant(session))return reply("Sesi engineering berakhir.",403);
    const seconds=b.action==="auto"?0:b.action==="on"?300:b.action==="off"?60:10;
    const k=keys(cfg.device),state=await readJson<Status>(k.status),now=Date.now();
    if(!state||now-state.seenAt>45000)return reply("JRAIoT belum terhubung.",409);
    if((b.action==="off"||b.action==="restart")&&!state.offAllowed)return reply("Izin maintenance lokal belum aktif.",409);
    const c:Command={id:randomBytes(16).toString("hex"),boot:state.boot,expiry:Math.floor(now/1000)+75,action:b.action,seconds,issuedAt:now,actor:grant.engineer+" / "+session.sub};
    const issued=await redisCommand(["EVAL",issueScript,4,k.status,k.pending,k.last,k.audit,state.boot,now,Math.floor(now/1000),JSON.stringify(c)]);
    if(issued!==1)return reply("Perangkat offline atau perintah sebelumnya belum selesai.",409);
    return NextResponse.json({ok:true,id:c.id},{headers});
  }catch{return reply("Perintah tidak dapat disimpan.",503);}
}
