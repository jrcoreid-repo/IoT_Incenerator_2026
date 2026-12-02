// Kontrak telemetry yang akan diisi gateway ESP32/JR-AIoT.
// Null = sensor belum tersedia; jangan mengisi angka buatan.
export const sensorKeys = ["furnace", "stack", "ambient", "humidity", "co", "h2", "voc", "smoke"] as const;
export type SensorKey = (typeof sensorKeys)[number];
export type SensorValues = Record<SensorKey, number | null>;

export type SensorDiagnostics = {
  cwt: { online: boolean; errors: number };
  ebyte: { online: boolean; ch4Connected: boolean; ch5Connected: boolean; errors: number };
  zeh100: { online: boolean; dataValid: boolean; warmupLike: boolean; flags: number | null; errors: number };
};

export const gasSamplingStates = ["standby","warming_up","sampling","resting","recovering","fault"] as const;
export type GasSample = { co: number; h2: number; voc: number; sampleCount: number; measuredAt: string; gasModuleC?: number };
export type GasSampling = {
  mode: "auto"; state: typeof gasSamplingStates[number]; powerOn: boolean;
  combustionActive: boolean | null; cycleIntervalSec: number; samplingDurationSec: number;
  warmupElapsedSec: number; retryCount: number; lastSample: GasSample | null; nextSampleAt: string | null;
};
export type GasHistoryPoint = GasSample & { deviceId: string };
const object = (v: unknown): v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const uint = (v: unknown, max: number) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
const stamp = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) && /(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v));
export function parseGasSample(value: unknown): GasSample | null {
  if (!object(value) || !stamp(value.measuredAt) || !uint(value.sampleCount,600) || value.sampleCount === 0 ||
    !["co","h2","voc"].every(k => typeof value[k] === "number" && Number.isFinite(value[k]) && (value[k] as number)>=0 && (value[k] as number)<=100000)) return null;
  const temp=value.gasModuleC;
  // Optional independent channel: bad temperature must not discard valid gas results.
  const temperatureValid=typeof temp==="number"&&Number.isFinite(temp)&&temp>=-50&&temp<=150;
  return {co:value.co as number,h2:value.h2 as number,voc:value.voc as number,sampleCount:value.sampleCount as number,measuredAt:new Date(value.measuredAt).toISOString(),...(temperatureValid?{gasModuleC:temp}:{})};
}
function parseGasSampling(v: unknown, receivedMs: number): GasSampling | null {
  if (!object(v) || v.mode !== "auto" || !gasSamplingStates.includes(v.state as GasSampling["state"]) ||
    typeof v.powerOn !== "boolean" || !(v.combustionActive === null || typeof v.combustionActive === "boolean") ||
    v.cycleIntervalSec !== 600 || v.samplingDurationSec !== 60 || !uint(v.warmupElapsedSec,600) || !uint(v.retryCount,2) ||
    !(v.nextSampleAt === null || (stamp(v.nextSampleAt) && Date.parse(v.nextSampleAt)<=receivedMs+900000))) return null;
  if ((v.state === "standby" || v.state === "resting") && v.powerOn) return null;
  if ((v.state === "warming_up" || v.state === "sampling") && !v.powerOn) return null;
  if (v.state === "standby" && v.combustionActive !== false) return null;
  const lastSample = v.lastSample === null ? null : parseGasSample(v.lastSample);
  if (v.lastSample !== null && (!lastSample || Date.parse(lastSample.measuredAt)>receivedMs+5000)) return null;
  return {mode:"auto",state:v.state as GasSampling["state"],powerOn:v.powerOn,combustionActive:v.combustionActive as boolean|null,
    cycleIntervalSec:600,samplingDurationSec:60,warmupElapsedSec:v.warmupElapsedSec as number,retryCount:v.retryCount as number,
    lastSample,nextSampleAt:v.nextSampleAt===null?null:new Date(v.nextSampleAt as string).toISOString()};
}

export type Telemetry = SensorValues & {
  gasModuleC?: number | null;
  gasSampling?: GasSampling;
  sensors?: SensorDiagnostics;
  deviceId: string;
  receivedAt: string; // Waktu penerimaan server, ISO UTC
};

export type GasTemperatureSample = { valueC: number; receivedAt: string };
export type TelemetryResponse = {
  latest: Telemetry | null;
  history: Telemetry[];
  storageReady: boolean;
  lastGasSample?: GasSample | null;
  lastGasTemperature?: GasTemperatureSample | null;
};

const ranges: Record<SensorKey, [number, number]> = {
  furnace: [-50, 1600],
  stack: [-50, 1600],
  ambient: [-50, 100],
  humidity: [0, 100],
  co: [0, 100000],
  h2: [0, 100000],
  voc: [0, 100000],
  smoke: [0, 100]
};

export function parseTelemetry(body: unknown): Telemetry | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const raw = body as Record<string, unknown>;
  const values = {} as SensorValues;
  let present = 0;
  for (const key of sensorKeys) {
    const value = raw[key];
    if (value === undefined || value === null) {
      values[key] = null;
      continue;
    }
    const [minimum, maximum] = ranges[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
      return null;
    }
    values[key] = value;
    present++;
  }
  const diagnostics = raw.sensors;
  let sensors: SensorDiagnostics | undefined;
  if (diagnostics !== undefined) {
    if (!diagnostics || typeof diagnostics !== "object" || Array.isArray(diagnostics)) return null;
    const value = diagnostics as Record<string, unknown>;
    const nested = (key: string) => value[key] && typeof value[key] === "object" && !Array.isArray(value[key])
      ? value[key] as Record<string, unknown> : null;
    const cwt = nested("cwt"), ebyte = nested("ebyte"), zeh100 = nested("zeh100");
    const count = (obj: Record<string, unknown> | null) =>
      obj && Number.isSafeInteger(obj.errors) && (obj.errors as number) >= 0 && (obj.errors as number) <= 4294967295;
    if (!cwt || !ebyte || !zeh100 || !count(cwt) || !count(ebyte) || !count(zeh100) ||
        typeof cwt.online !== "boolean" || typeof ebyte.online !== "boolean" ||
        typeof ebyte.ch4Connected !== "boolean" || typeof ebyte.ch5Connected !== "boolean" ||
        typeof zeh100.online !== "boolean" || typeof zeh100.dataValid !== "boolean" ||
        typeof zeh100.warmupLike !== "boolean" ||
        !(zeh100.flags === null || (Number.isInteger(zeh100.flags) && (zeh100.flags as number) >= 0 && (zeh100.flags as number) <= 255))) return null;
    sensors = {
      cwt: { online: cwt.online as boolean, errors: cwt.errors as number },
      ebyte: { online: ebyte.online as boolean, ch4Connected: ebyte.ch4Connected as boolean,
        ch5Connected: ebyte.ch5Connected as boolean, errors: ebyte.errors as number },
      zeh100: { online: zeh100.online as boolean, dataValid: zeh100.dataValid as boolean,
        warmupLike: zeh100.warmupLike as boolean, flags: zeh100.flags as number | null,
        errors: zeh100.errors as number }
    };
  }
  let gasModuleC: number | null | undefined;
  if (raw.gasModuleC !== undefined) {
    if (raw.gasModuleC !== null && (typeof raw.gasModuleC !== "number" ||
        !Number.isFinite(raw.gasModuleC) || raw.gasModuleC < -50 || raw.gasModuleC > 150)) return null;
    gasModuleC = raw.gasModuleC as number | null;
  }
  const receivedAt = new Date().toISOString();
  const gasSampling = raw.gasSampling === undefined ? undefined : parseGasSampling(raw.gasSampling,Date.parse(receivedAt));
  if (raw.gasSampling !== undefined && !gasSampling) return null;
  if (gasSampling && (gasSampling.state !== "sampling" || !sensors?.zeh100.online || !sensors.zeh100.dataValid || sensors.zeh100.warmupLike)) {
    values.co=values.h2=values.voc=null; gasModuleC=null;
  }
  if (present === 0 && !sensors && !gasSampling) return null;
  const deviceId = typeof raw.deviceId === "string" ? raw.deviceId.trim() : "JR-AIoT";
  if (deviceId.length < 1 || deviceId.length > 48 || !/^[a-zA-Z0-9_-]+$/.test(deviceId)) return null;
  return { ...values, ...(sensors ? { sensors } : {}), ...(gasModuleC !== undefined ? { gasModuleC } : {}), ...(gasSampling ? {gasSampling} : {}), deviceId, receivedAt };
}

export function isTelemetry(value: unknown): value is Telemetry {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.receivedAt !== "string" || !Number.isFinite(Date.parse(v.receivedAt))) return false;
  if (typeof v.deviceId !== "string") return false;
  if (!sensorKeys.every((key) => v[key] === null || (typeof v[key] === "number" && Number.isFinite(v[key])))) return false;
  if (v.gasModuleC !== undefined && v.gasModuleC !== null && (typeof v.gasModuleC !== "number" || !Number.isFinite(v.gasModuleC))) return false;
  if (v.gasSampling !== undefined && !parseGasSampling(v.gasSampling,Date.parse(v.receivedAt))) return false;
  if (v.sensors !== undefined) {
    const sensors = v.sensors as Record<string, unknown>;
    if (!sensors || typeof sensors !== "object" || Array.isArray(sensors)) return false;
    if (!["cwt", "ebyte", "zeh100"].every(k => sensors[k] !== null && typeof sensors[k] === "object")) return false;
  }
  return true;
}

/** Last completed sample for auto mode; for continuous mode only a valid current triple. */
export function completedGasSample(data: Telemetry | null): GasSample | null {
  if (!data) return null;
  if (data.gasSampling) return data.gasSampling.lastSample;
  const z=data.sensors?.zeh100;
  if (z && (!z.online || !z.dataValid || z.warmupLike)) return null;
  return parseGasSample({co:data.co,h2:data.h2,voc:data.voc,sampleCount:1,measuredAt:data.receivedAt});
}

/** Independent instantaneous module temperature; not a completed gas average.
 * Timestamp is server receipt, since firmware provides no separate acquisition time. */
export function parseGasTemperatureSample(value: unknown): GasTemperatureSample|null {
  if(!object(value)||!stamp(value.receivedAt)||typeof value.valueC!=="number"||
    !Number.isFinite(value.valueC)||value.valueC < -50||value.valueC > 150)return null;
  return {valueC:value.valueC,receivedAt:new Date(value.receivedAt).toISOString()};
}
export function observedGasTemperature(data:Telemetry|null):GasTemperatureSample|null {
  if(!data)return null;
  const z=data.sensors?.zeh100;
  if(!z||!z.online||!z.dataValid||z.warmupLike)return null;
  if(data.gasSampling&&(data.gasSampling.state!=="sampling"||!data.gasSampling.powerOn))return null;
  return parseGasTemperatureSample({valueC:data.gasModuleC,receivedAt:data.receivedAt});
}
