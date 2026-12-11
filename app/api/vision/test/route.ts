import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { currentSession } from "@/lib/current-session";
import { redisCommand } from "@/lib/redis-command";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BYTES = 512 * 1024;
const KEY = "jraiot:vision:test:latest:v1";
const HEADERS = { "Cache-Control": "private, no-store, max-age=0", "X-Content-Type-Options": "nosniff" };

function reply(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: HEADERS });
}
function matches(a: string, b: string) {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

export async function GET() {
  try {
    if (!await currentSession()) return reply({ error: "Login diperlukan." }, 401);
    const saved = await redisCommand(["GET", KEY]);
    return reply({ latest: typeof saved === "string" ? JSON.parse(saved) : null });
  } catch {
    return reply({ error: "Gambar uji tidak dapat dibaca." }, 503);
  }
}

export async function POST(request: Request) {
  const key = process.env.VISION_INGEST_KEY;
  if (!key || key.length < 32) return reply({ error: "Vision belum dikonfigurasi." }, 503);
  if (!matches(request.headers.get("authorization") ?? "", "Bearer " + key)) return reply({ error: "Akses ditolak." }, 401);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/jpeg")
    return reply({ error: "Gunakan JPEG." }, 415);
  const size = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size < 4 || size > MAX_BYTES)
    return reply({ error: "JPEG harus berukuran 4 sampai 524288 byte dengan Content-Length." }, 413);
  if (!request.body) return reply({ error: "Gambar kosong." }, 400);
  try {
    // Separate from telemetry and account keys; one upload per 10 seconds.
    const lock = await redisCommand(["SET", KEY + ":rate", "1", "NX", "EX", 10]);
    if (lock !== "OK") return reply({ error: "Tunggu sebelum mengirim lagi." }, 429);
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_BYTES || length > size) {
          await reader.cancel();
          return reply({ error: "Gambar terlalu besar." }, 413);
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const image = Buffer.concat(chunks, length);
    // Transport test only: check JPEG framing, not a full image decode.
    if (length !== size || length < 4 || image[0] !== 255 || image[1] !== 216 ||
        image[length - 2] !== 255 || image[length - 1] !== 217)
      return reply({ error: "Format JPEG tidak sesuai." }, 400);
    const receivedAt = new Date().toISOString();
    // Atomic latest-only record, expires after 24h. Never writes sensor telemetry.
    await redisCommand(["SET", KEY, JSON.stringify({
      source: "test", receivedAt, jpegBase64: image.toString("base64")
    }), "EX", 86400]);
    return reply({ ok: true, receivedAt, source: "test", inference: false }, 201);
  } catch {
    return reply({ error: "Gambar uji tidak dapat disimpan." }, 503);
  }
}
