import {NextResponse} from "next/server";
import {currentSession} from "@/lib/current-session";
import {trustedAuthRequest} from "@/lib/request-security";
import {consumeLoginAttempt,clearAccountLoginAttempts} from "@/lib/login-rate-limit";
import {ENGINEERING_COOKIE,engineeringCookieOptions,engineeringConfigured,verifyEngineeringPassword,issueEngineeringGrant,revokeEngineeringGrant} from "@/lib/jraiot-engineering";
export const runtime="nodejs";
export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store, max-age=0"};
const reply=(message:string,status:number)=>NextResponse.json({message},{status,headers});
export async function POST(request:Request){
 if(!trustedAuthRequest(request))return reply("Permintaan ditolak.",403);
 try{
  const session=await currentSession();
  if(session?.role!=="admin")return reply("Khusus pengelola aplikasi.",403);
  if(!engineeringConfigured())return reply("Akses engineering belum dikonfigurasi. Hubungi JRCORE.",503);
  if(!request.headers.get("content-type")?.startsWith("application/json"))return reply("Gunakan JSON.",415);
  if(Number(request.headers.get("content-length")??0)>2048)return reply("Permintaan terlalu besar.",413);
  const raw=await request.text();if(Buffer.byteLength(raw)>2048)return reply("Permintaan terlalu besar.",413);
  let b;try{b=JSON.parse(raw);}catch{return reply("Permintaan tidak valid.",400);}
  if(!b||typeof b.id!=="string"||b.id.length>64||typeof b.password!=="string"||b.password.length>128)return reply("Kredensial engineering salah.",401);
  const bucket="jraiot-engineering-unlock";
  const limit=await consumeLoginAttempt(bucket,request);
  if(!limit.allowed)return NextResponse.json({message:"Terlalu banyak percobaan. Coba lagi nanti."},{status:429,headers:{...headers,"Retry-After":String(limit.retryAfter)}});
  if(!await verifyEngineeringPassword(b.id,b.password))return reply("Kredensial engineering salah.",401);
  await clearAccountLoginAttempts(bucket);
  const grant=await issueEngineeringGrant(session,b.id);
  const response=NextResponse.json({ok:true},{headers});
  response.cookies.set(ENGINEERING_COOKIE,grant.token,{...engineeringCookieOptions,maxAge:grant.ttl});
  return response;
 }catch{return reply("Akses engineering tidak tersedia.",503);}
}
export async function DELETE(request:Request){
 if(!trustedAuthRequest(request))return reply("Permintaan ditolak.",403);
 try{
  const session=await currentSession();
  if(session?.role!=="admin")return reply("Khusus pengelola aplikasi.",403);
  await revokeEngineeringGrant(session);
  const response=NextResponse.json({ok:true},{headers});
  response.cookies.set(ENGINEERING_COOKIE,"",{...engineeringCookieOptions,maxAge:0});
  return response;
 }catch{return reply("Belum dapat mengunci sesi. Coba lagi.",503);}
}
