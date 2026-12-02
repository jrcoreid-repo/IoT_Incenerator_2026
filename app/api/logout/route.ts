import { NextResponse } from "next/server";
import { trustedAuthRequest } from "@/lib/request-security";
import { currentSession } from "@/lib/current-session";
import { ENGINEERING_COOKIE,engineeringCookieOptions,revokeEngineeringGrant } from "@/lib/jraiot-engineering";

export async function POST(request: Request) {
  if (!trustedAuthRequest(request)) {
    return NextResponse.json({ message: "Permintaan ditolak." }, {
      status: 403,
      headers: { "Cache-Control": "private, no-store, max-age=0" }
    });
  }
  let revoked=true;
  try{await revokeEngineeringGrant(await currentSession());}catch{revoked=false;}
  const response = NextResponse.json(revoked?{ok:true}:{message:"Sesi browser dihapus; pencabutan sesi engineering belum terkonfirmasi."}, {
    status:revoked?200:503,
    headers: { "Cache-Control": "private, no-store, max-age=0" }
  });
  response.cookies.set("jr_admin", "", {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
    priority: "high"
  });
  response.cookies.set(ENGINEERING_COOKIE,"",{...engineeringCookieOptions,maxAge:0});
  return response;
}
