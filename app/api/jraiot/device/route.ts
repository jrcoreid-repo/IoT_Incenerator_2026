import { NextResponse } from "next/server";
import { remoteConfig,matches,keys,headers,idPattern,pollScript,type Command,type Status } from "@/lib/jraiot-remote";
import { redisCommand } from "@/lib/redis-command";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export async function POST(request:Request){
  const cfg=remoteConfig();
  if(!cfg||!matches(request.headers.get("authorization")??"","Bearer "+cfg.key))return new Response(null,{status:403,headers});
  if(Number(request.headers.get("content-length")??0)>256)return new Response(null,{status:413,headers});
  try{
    const raw=await request.text();
    if(raw.length>256)return new Response(null,{status:413,headers});
    const p=raw.split("|");
    const [device,boot,ack,result,mode,power,off]=p;
    if(p.length!==7||device!==cfg.device||!idPattern.test(boot)||!(ack==="-"||idPattern.test(ack))||
       !["none","applied","rejected","ended"].includes(result)||!["auto","on","off","restart"].includes(mode)||!["0","1"].includes(power)||!["0","1"].includes(off))return new Response(null,{status:400,headers});
    const now=Date.now(),k=keys(device);
    const state:Status={boot,ack,result,mode,power:power==="1",offAllowed:off==="1",seenAt:now};
    const rawCommand=await redisCommand(["EVAL",pollScript,2,k.status,k.pending,JSON.stringify(state),boot,Math.floor(now/1000)]);
    if(typeof rawCommand!=="string"||!rawCommand)return new Response(null,{status:204,headers});
    const c=JSON.parse(rawCommand) as Command;
    return new NextResponse([c.id,c.boot,c.expiry,c.action,c.seconds].join("|"),{headers:{...headers,"Content-Type":"text/plain"}});
  }catch{return new Response(null,{status:503,headers});}
}
