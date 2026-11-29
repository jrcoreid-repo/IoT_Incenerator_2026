import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { redisCommand } from "@/lib/redis-command";
export const headers={"Cache-Control":"private, no-store, max-age=0"};
export const idPattern=/^[a-f0-9]{32}$/;
export function remoteConfig(){
  const device=process.env.JRAIOT_REMOTE_DEVICE_ID;
  const key=process.env.JRAIOT_REMOTE_KEY;
  return process.env.JRAIOT_REMOTE_ENABLED==="1" && device && /^[A-Za-z0-9_-]{1,48}$/.test(device) && key && key.length>=32 && key!=="PASTE_INDEPENDENT_REMOTE_KEY_HERE" && key!==process.env.TELEMETRY_INGEST_KEY ? {device,key}:null;
}
export function matches(a:string,b:string){return timingSafeEqual(createHash("sha256").update(a).digest(),createHash("sha256").update(b).digest());}
export const keys=(device:string)=>({status:"adi:remote:status:"+device,pending:"adi:remote:pending:"+device,last:"adi:remote:last:"+device,audit:"adi:remote:audit:"+device});
export type Status={boot:string;ack:string;result:string;mode:string;power:boolean;offAllowed:boolean;seenAt:number};
export type Command={id:string;boot:string;expiry:number;action:string;seconds:number;issuedAt:number;actor:string};
export async function readJson<T>(key:string):Promise<T|null>{const raw=await redisCommand(["GET",key]);return typeof raw==="string"?JSON.parse(raw) as T:null;}
export const issueScript=`
local s=redis.call('GET',KEYS[1])
if not s then return 0 end
local status=cjson.decode(s)
if status.boot~=ARGV[1] or tonumber(ARGV[2])-status.seenAt>45000 then return 0 end
if redis.call('EXISTS',KEYS[2])==1 then return -1 end
local prior=redis.call('GET',KEYS[3])
if prior then
  local p=cjson.decode(prior)
  if p.expiry>tonumber(ARGV[3]) and p.boot==status.boot and p.id~=status.ack then return -1 end
end
redis.call('SET',KEYS[2],ARGV[4],'EX',75)
redis.call('SET',KEYS[3],ARGV[4],'EX',604800)
redis.call('LPUSH',KEYS[4],ARGV[4])
redis.call('LTRIM',KEYS[4],0,199)
redis.call('EXPIRE',KEYS[4],604800)
return 1
`;
export const pollScript=`
redis.call('SET',KEYS[1],ARGV[1],'EX',45)
local command=redis.call('GET',KEYS[2])
if not command then return '' end
local c=cjson.decode(command)
redis.call('DEL',KEYS[2])
if c.boot~=ARGV[2] or c.expiry<=tonumber(ARGV[3]) then return '' end
return command
`;
