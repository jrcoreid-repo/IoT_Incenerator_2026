import {redirect} from "next/navigation";
import {currentSession} from "@/lib/current-session";
import ControlPanel from "@/components/jraiot-control-panel";
export const dynamic="force-dynamic";
export const metadata={title:"JRAIoT Device Console",icons:{icon:"/jrcore-logo.png"}};
export default async function Page(){
  const session=await currentSession();
  if(session?.role!=="admin")redirect("/login");
  return <ControlPanel/>;
}
