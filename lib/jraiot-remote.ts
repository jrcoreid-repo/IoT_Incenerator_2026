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
export type Status={boot:string;ack:string;result:string;mode:string;power:boolean;offAllowed:boolean;seenAt:number;ackAt?:number;deliveredId?:string;deliveredAt?:number;pollIntervalMs?:number;io?:{do2Coil:boolean|null;di1Raw:0|1|null;ai1Raw:number|null;ai1MilliVolts:number|null};metrics?:{firmware:string;uptimeSec:number;rssiDbm:number;httpMs:number|null;httpCode:number|null;heapBytes:number}};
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
local state=cjson.decode(ARGV[1])
local old=redis.call('GET',KEYS[1])
if old then
  local p=cjson.decode(old)
  if p.boot==state.boot then
    state.pollIntervalMs=math.max(0,state.seenAt-p.seenAt)
    if p.deliveredId then state.deliveredId=p.deliveredId;state.deliveredAt=p.deliveredAt end
    if state.ack~='-' and p.ack==state.ack then state.ackAt=p.ackAt end
  end
end
if state.ack~='-' and not state.ackAt then state.ackAt=state.seenAt end
local command=redis.call('GET',KEYS[2])
local reply=''
if command then
  local c=cjson.decode(command)
  redis.call('DEL',KEYS[2])
  if c.boot==ARGV[2] and c.expiry>tonumber(ARGV[3]) then
    state.deliveredId=c.id;state.deliveredAt=state.seenAt;reply=command
  end
end
-- Keep last observation for engineering inspection; stale check remains 45 s.
redis.call('SET',KEYS[1],cjson.encode(state),'EX',604800)
return reply
`;
