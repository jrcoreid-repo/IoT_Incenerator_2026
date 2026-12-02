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
    if(![7,13,17].includes(p.length)||device!==cfg.device||!idPattern.test(boot)||!(ack==="-"||idPattern.test(ack))||
       !["none","applied","rejected","ended"].includes(result)||!["auto","on","off","restart"].includes(mode)||!["0","1"].includes(power)||!["0","1"].includes(off))return new Response(null,{status:400,headers});
    const now=Date.now(),k=keys(device);
    const state:Status={boot,ack,result,mode,power:power==="1",offAllowed:off==="1",seenAt:now};
    if(p.length>=13){
      const [firmware,up,rssi,ms,code,heap]=p.slice(7);
      const integer=(v:string,min:number,max:number)=>/^-?\d+$/.test(v)&&Number.isSafeInteger(Number(v))&&Number(v)>=min&&Number(v)<=max;
      if(!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(firmware)||!integer(up,0,4294967)||!integer(rssi,-127,0)||!integer(ms,-1,120000)||!integer(code,-999,599)||!integer(heap,0,16777216))return new Response(null,{status:400,headers});
      state.metrics={firmware,uptimeSec:Number(up),rssiDbm:Number(rssi),httpMs:ms==="-1"?null:Number(ms),httpCode:ms==="-1"?null:Number(code),heapBytes:Number(heap)};
    }
    if(p.length===17){
      const [coil,di,adc,mv]=p.slice(13);
      const intOrUnknown=(v:string,max:number)=>v==="-"||(/^\d+$/.test(v)&&Number.isSafeInteger(Number(v))&&Number(v)<=max);
      if(!["-","0","1"].includes(coil)||!["-","0","1"].includes(di)||!intOrUnknown(adc,4095)||!intOrUnknown(mv,5000)||(adc==="-")!==(mv==="-"))return new Response(null,{status:400,headers});
      state.io={do2Coil:coil==="-"?null:coil==="1",di1Raw:di==="-"?null:di==="1"?1:0,ai1Raw:adc==="-"?null:Number(adc),ai1MilliVolts:mv==="-"?null:Number(mv)};
    }
    const rawCommand=await redisCommand(["EVAL",pollScript,2,k.status,k.pending,JSON.stringify(state),boot,Math.floor(now/1000)]);
    if(typeof rawCommand!=="string"||!rawCommand)return new Response(null,{status:204,headers});
    const c=JSON.parse(rawCommand) as Command;
    return new NextResponse([c.id,c.boot,c.expiry,c.action,c.seconds].join("|"),{headers:{...headers,"Content-Type":"text/plain"}});
  }catch{return new Response(null,{status:503,headers});}
}
