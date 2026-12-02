import type { GasSample, GasTemperatureSample, Telemetry, TelemetryResponse } from "./telemetry";
import { completedGasSample, parseGasSample, isTelemetry, observedGasTemperature, parseGasTemperatureSample } from "./telemetry";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { hasRedisStorage, redisCommand } from "./redis-command";

// Live monitoring follows the ESP's 10s transmit cadence.
// The separate research archive is sampled at most once every 10 seconds and
// never exposes or retains readings older than 7 rolling days.
export const LOG_INTERVAL_MS = 10_000;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_ARCHIVE_ROWS = Math.ceil(RETENTION_MS / LOG_INTERVAL_MS);
const RETENTION_SECONDS = RETENTION_MS / 1000;
const LIVE_HISTORY = "adi:telemetry:history";
const ARCHIVE = "adi:telemetry:archive:v1";
const LAST_ARCHIVED = "adi:telemetry:last-archived-ms:v1";
const LIVE_LIMIT = 120;
const GAS_LAST = "adi:telemetry:last-gas:v1:";
const lastGasLocal = new Map<string,GasSample>();
const GAS_TEMP_LAST = "adi:telemetry:last-gas-temp:v1:";
const lastGasTempLocal = new Map<string,GasTemperatureSample>();
const PAGE_SIZE = 1000;

// Lua performs all writes atomically: each incoming reading updates live;
// at most one 10s archive record is added; old archive members are pruned.
// A 7-day key TTL removes the entire archive when the device stops forever.
const INGEST_SCRIPT = `
redis.call('LPUSH', KEYS[1], ARGV[2])
redis.call('LTRIM', KEYS[1], 0, tonumber(ARGV[3]) - 1)
if ARGV[7] ~= '' then
  local old = redis.call('GET', KEYS[4])
  if not old or cjson.decode(old).measuredAt < cjson.decode(ARGV[7]).measuredAt then
    redis.call('SET', KEYS[4], ARGV[7], 'EX', tonumber(ARGV[5]))
  end
end
if ARGV[8] ~= '' then
  local old = redis.call('GET', KEYS[5])
  if not old or cjson.decode(old).receivedAt < cjson.decode(ARGV[8]).receivedAt then
    redis.call('SET', KEYS[5], ARGV[8], 'EX', tonumber(ARGV[5]))
  end
end
local now = tonumber(ARGV[1])
local last = tonumber(redis.call('GET', KEYS[3]) or '0')
if now - last >= tonumber(ARGV[4]) or now < last then
  redis.call('ZADD', KEYS[2], now, ARGV[2])
  redis.call('SET', KEYS[3], now, 'EX', tonumber(ARGV[5]))
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', '(' .. tostring(now - tonumber(ARGV[6])))
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[5]))
  return 1
end
return 0
`;

const LOCAL_FILE = join(process.cwd(), ".local-data", "telemetry-7days.jsonl");
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let liveLocal: Telemetry[] = [];
let archiveLocal: Telemetry[] | null = null;
let lastArchivedLocal = 0;
let lastPruneLocal = 0;
let localSerial: Promise<void> = Promise.resolve();

function decode(value: unknown): Telemetry | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isTelemetry(parsed) ? parsed : null;
  } catch { return null; }
}

function runLocalExclusive<T>(task: () => Promise<T>): Promise<T> {
  // Serialize HTTP writes so local JSONL never interleaves or double samples.
  const next = localSerial.then(task, task);
  localSerial = next.then(() => undefined, () => undefined);
  return next;
}

async function loadLocalArchive(): Promise<Telemetry[]> {
  if (archiveLocal) return archiveLocal;
  if (process.env.NODE_ENV === "production") throw new Error("Redis diperlukan untuk produksi.");
  let raw = "";
  try { raw = await readFile(LOCAL_FILE, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const cutoff = Date.now() - RETENTION_MS;
  archiveLocal = raw.split("\n").map(line => decode(line))
    .filter((item): item is Telemetry => item !== null && Date.parse(item.receivedAt) >= cutoff)
    .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
  lastArchivedLocal = archiveLocal.length ? Date.parse(archiveLocal[archiveLocal.length - 1].receivedAt) : 0;
  // The first new log after a restart also compacts expired rows on disk.
  lastPruneLocal = 0;
  return archiveLocal;
}

async function compactLocalArchive(now: number) {
  if (!archiveLocal) return;
  archiveLocal = archiveLocal.filter(item => Date.parse(item.receivedAt) >= now - RETENTION_MS);
  await mkdir(dirname(LOCAL_FILE), { recursive: true, mode: 0o700 });
  const temp = LOCAL_FILE + "." + randomBytes(6).toString("hex") + ".tmp";
  await writeFile(temp, archiveLocal.map(item => JSON.stringify(item)).join("\n") + (archiveLocal.length ? "\n" : ""), {
    flag: "wx", mode: 0o600
  });
  await rename(temp, LOCAL_FILE);
  lastPruneLocal = now;
}

export function isStorageReady() {
  return Boolean(hasRedisStorage()) || process.env.NODE_ENV !== "production";
}

export async function appendTelemetry(data: Telemetry) {
  const now = Date.parse(data.receivedAt);
  if (!Number.isFinite(now)) throw new Error("Timestamp telemetry tidak valid.");
  const gasSample=completedGasSample(data);
  const gasTemp=observedGasTemperature(data);
  if (hasRedisStorage()) {
    await redisCommand([
      "EVAL", INGEST_SCRIPT, 5, LIVE_HISTORY, ARCHIVE, LAST_ARCHIVED, GAS_LAST+data.deviceId, GAS_TEMP_LAST+data.deviceId,
      now, JSON.stringify(data), LIVE_LIMIT, LOG_INTERVAL_MS, RETENTION_SECONDS, RETENTION_MS, gasSample?JSON.stringify(gasSample):"", gasTemp?JSON.stringify(gasTemp):""
    ]);
    return;
  }
  if (process.env.NODE_ENV === "production") throw new Error("Penyimpanan produksi belum dikonfigurasi.");
  await runLocalExclusive(async () => {
    const old=lastGasLocal.get(data.deviceId);
    if(gasSample && (!old || gasSample.measuredAt>old.measuredAt)) lastGasLocal.set(data.deviceId,gasSample);
    const oldTemp=lastGasTempLocal.get(data.deviceId);
    if(gasTemp&&(!oldTemp||gasTemp.receivedAt>oldTemp.receivedAt))lastGasTempLocal.set(data.deviceId,gasTemp);
    liveLocal = [...liveLocal.slice(-(LIVE_LIMIT - 1)), data];
    const archive = await loadLocalArchive();
    if (now - lastArchivedLocal < LOG_INTERVAL_MS && now >= lastArchivedLocal) return;
    archive.push(data);
    lastArchivedLocal = now;
    await mkdir(dirname(LOCAL_FILE), { recursive: true, mode: 0o700 });
    await appendFile(LOCAL_FILE, JSON.stringify(data) + "\n", { mode: 0o600 });
    if (now - lastPruneLocal >= PRUNE_INTERVAL_MS) await compactLocalArchive(now);
  });
}

export async function readTelemetry(): Promise<TelemetryResponse> {
  if (hasRedisStorage()) {
    const items = await redisCommand(["LRANGE", LIVE_HISTORY, 0, LIVE_LIMIT - 1]);
    const history = (Array.isArray(items) ? items : []).map(decode)
      .filter((item): item is Telemetry => item !== null).reverse();
    const latest=history.at(-1) ?? null;
    const cached=latest ? await redisCommand(["GET",GAS_LAST+latest.deviceId]) : null;
    let lastGasSample: GasSample|null=null;
    try { if(typeof cached==="string") lastGasSample=parseGasSample(JSON.parse(cached)); } catch {}
    const fallback=history.slice().reverse().filter(p=>p.deviceId===latest?.deviceId).map(completedGasSample).find(Boolean) ?? null;
    if(fallback && (!lastGasSample || fallback.measuredAt>lastGasSample.measuredAt)) lastGasSample=fallback;
    const tempCached=latest?await redisCommand(["GET",GAS_TEMP_LAST+latest.deviceId]):null;
    let lastGasTemperature:GasTemperatureSample|null=null;
    try {if(typeof tempCached==="string")lastGasTemperature=parseGasTemperatureSample(JSON.parse(tempCached));}catch{}
    const tempFallback=history.slice().reverse().filter(p=>p.deviceId===latest?.deviceId).map(observedGasTemperature).find(Boolean)??null;
    if(tempFallback&&(!lastGasTemperature||tempFallback.receivedAt>lastGasTemperature.receivedAt))lastGasTemperature=tempFallback;
    if(lastGasTemperature&&Date.parse(lastGasTemperature.receivedAt)<Date.now()-RETENTION_MS)lastGasTemperature=null;
    return {latest,history,storageReady:true,lastGasSample,lastGasTemperature};
  }
  if (process.env.NODE_ENV === "production") {
    return { latest: null, history: [], storageReady: false };
  }
  const latest=liveLocal.at(-1) ?? null;
  const temp=latest?lastGasTempLocal.get(latest.deviceId)??null:null;
  return { latest, history: [...liveLocal], storageReady: true, lastGasSample: latest?lastGasLocal.get(latest.deviceId)??null:null,lastGasTemperature:temp&&Date.parse(temp.receivedAt)>=Date.now()-RETENTION_MS?temp:null };
}

// A paged iterator avoids materializing a week of 60,480 rows in server memory.
// Date filtering is enforced here as defense-in-depth, including offline files.
export async function* iterateArchived(fromMs: number, untilMs: number): AsyncGenerator<Telemetry> {
  const min = Math.max(fromMs, Date.now() - RETENTION_MS);
  const max = Math.min(untilMs, Date.now());
  if (min > max) return;
  if (hasRedisStorage()) {
    let cursor = min;
    while (cursor <= max) {
      const result = await redisCommand(["ZRANGEBYSCORE", ARCHIVE, cursor, max, "LIMIT", 0, PAGE_SIZE]);
      if (!Array.isArray(result) || result.length === 0) return;
      let last = cursor - 1;
      for (const raw of result) {
        const item = decode(raw);
        if (!item) continue;
        const time = Date.parse(item.receivedAt);
        if (time >= cursor && time <= max) { yield item; last = Math.max(last, time); }
      }
      if (result.length < PAGE_SIZE || last < cursor) return;
      cursor = last + 1;
    }
    return;
  }
  if (process.env.NODE_ENV === "production") throw new Error("Redis diperlukan untuk produksi.");
  // A single process owns local development writes. Snapshot the data to avoid
  // mutation while iterating across await points.
  const items = await runLocalExclusive(async () => [...await loadLocalArchive()]);
  for (const item of items) {
    const time = Date.parse(item.receivedAt);
    if (time >= min && time <= max) yield item;
  }
}
