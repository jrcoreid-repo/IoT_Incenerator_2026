import {redirect} from "next/navigation";
import {currentSession} from "@/lib/current-session";
import ControlPanel from "@/components/jraiot-control-panel";
export const dynamic="force-dynamic";
export default async function Page(){
  const session=await currentSession();
  if(session?.role!=="admin")redirect("/login");
  return <ControlPanel/>;
}
