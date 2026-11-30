import "server-only";
import {createHash,randomBytes,timingSafeEqual} from "node:crypto";
import {cookies} from "next/headers";
import type {SessionIdentity} from "@/lib/auth";
import {passwordDigest} from "@/lib/operator-store";
import {redisCommand} from "@/lib/redis-command";
export const ENGINEERING_COOKIE="jr_engineering";
export const ENGINEERING_TTL=15*60;
const digest=(s:string)=>createHash("sha256").update(s).digest("hex");
const equal=(a:string,b:string)=>timingSafeEqual(Buffer.from(digest(a),"hex"),Buffer.from(digest(b),"hex"));
export const engineeringCookieOptions={httpOnly:true,sameSite:"strict" as const,secure:process.env.NODE_ENV==="production",path:"/",priority:"high" as const};
function config(){
 const id=process.env.JRAIOT_ENGINEER_ID,salt=process.env.JRAIOT_ENGINEER_SALT,hash=process.env.JRAIOT_ENGINEER_HASH;
 if(!id||!/^[a-zA-Z0-9._-]{3,64}$/.test(id)||!salt||!/^[a-f0-9]{32}$/.test(salt)||!hash||!/^[a-f0-9]{128}$/.test(hash))return null;
 return {id,salt,hash,version:digest(id+":"+salt+":"+hash)};
}
export function engineeringConfigured(){return !!config();}
export async function verifyEngineeringPassword(id:string,password:string){
 const cfg=config();
 if(!cfg||!equal(id,cfg.id)||password.length<16||password.length>128||equal(password,process.env.ADMIN_PASSWORD??""))return false;
 return equal(await passwordDigest(password,cfg.salt),cfg.hash);
}
const sessionKey=(session:SessionIdentity)=>"adi:engineering:v1:"+digest(session.jti);
type Grant={tokenHash:string;subject:string;engineer:string;version:string;expiresAt:number};
export async function issueEngineeringGrant(session:SessionIdentity,id:string){
 const cfg=config();
 if(session.role!=="admin"||!cfg||id!==cfg.id)throw Error("Engineering access unavailable");
 const token=randomBytes(32).toString("hex");
 const expiresAt=Math.min(Date.now()+ENGINEERING_TTL*1000,session.exp);
 const ttl=Math.floor((expiresAt-Date.now())/1000);
 if(ttl<1)throw Error("Application session expired");
 const value:Grant={tokenHash:digest(token),subject:session.sub,engineer:id,version:cfg.version,expiresAt};
 if(await redisCommand(["SET",sessionKey(session),JSON.stringify(value),"EX",ttl])!=="OK")throw Error("Engineering storage unavailable");
 return {token,ttl};
}
export async function currentEngineeringGrant(session:SessionIdentity|null):Promise<Grant|null>{
 const cfg=config();
 if(!session||session.role!=="admin"||!cfg||session.exp<=Date.now())return null;
 const token=(await cookies()).get(ENGINEERING_COOKIE)?.value;
 if(!token||!/^[a-f0-9]{64}$/.test(token))return null;
 const raw=await redisCommand(["GET",sessionKey(session)]);
 if(typeof raw!=="string")return null;
 try{const g=JSON.parse(raw) as Grant;
 return typeof g.tokenHash==="string"&&equal(g.tokenHash,digest(token))&&g.subject===session.sub&&g.engineer===cfg.id&&g.version===cfg.version&&Number.isFinite(g.expiresAt)&&g.expiresAt>Date.now()&&g.expiresAt<=session.exp?g:null;
 }catch{return null;}
}
export async function revokeEngineeringGrant(session:SessionIdentity|null){
 if(session?.role==="admin")await redisCommand(["DEL",sessionKey(session)]);
}
