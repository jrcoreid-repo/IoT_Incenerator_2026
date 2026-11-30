import {redirect} from "next/navigation";
import {currentSession} from "@/lib/current-session";
import ControlPanel from "@/components/jraiot-control-panel";
import EngineeringLogin from "@/components/jraiot-engineering-login";
import {currentEngineeringGrant,engineeringConfigured} from "@/lib/jraiot-engineering";
export const dynamic="force-dynamic";
export const metadata={title:"JRAIoT Device Console",icons:{icon:"/jrcore-logo.png"}};
export default async function Page(){
  const session=await currentSession();
  if(session?.role!=="admin")redirect("/login");
  let grant=null;
  try{grant=await currentEngineeringGrant(session);}catch{/* Storage failure: never show controls. */}
  return grant?<ControlPanel/>:<EngineeringLogin configured={engineeringConfigured()}/>;
}
