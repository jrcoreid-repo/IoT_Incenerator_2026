// Test the actual TypeScript rule module without changing production imports.
// This module has type-only dependencies, eliminated by transpileModule.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const src = readFileSync(new URL("../lib/logic-tree.ts", import.meta.url), "utf8");
const js = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
const moduleExports = {};
runInNewContext(js, { exports: moduleExports });
const { evaluateLoT } = moduleExports;
const sample = (overrides = {}) => ({
  deviceId: "ADI-EG118-01",
  receivedAt: new Date().toISOString(),
  furnace: 31.4, stack: 30.7, ambient: 29.6, humidity: 69.4,
  co: 0, h2: 0, voc: 0, smoke: null, ...overrides
});

test("idle incinerator 31C and zero CO/VOC must never produce misleading 42/100", () => {
  const result = evaluateLoT(sample(), null);
  assert.equal(result.process, "TIDAK AKTIF");
  assert.equal(result.furanIndex, null);
  assert.equal(result.furanLevel, "TIDAK DINILAI");
  assert.ok(result.rules.includes("FURAN_PROCESS_IDLE"));
  assert.ok(!result.rules.includes("FURAN_INDEX_WARNING"));
});

test("idle furnace without chimney measurement must not fabricate a risk score", () => {
  const result = evaluateLoT(sample({ stack: null }), null);
  assert.equal(result.furanIndex, null);
  assert.ok(result.rules.includes("FURAN_IDLE_STACK_UNKNOWN"));
});

test("warm stack with idle furnace is not misclassified as safe", () => {
  const result = evaluateLoT(sample({ stack: 250 }), null);
  assert.equal(result.furanIndex, null);
  assert.ok(result.rules.includes("FURAN_COOLING_UNEVALUATED"));
  assert.ok(result.recommendations.some(x => x.includes("pendinginan")));
});

test("CO alert remains active even when furan index is paused", () => {
  const result = evaluateLoT(sample({ co: 200 }), null);
  assert.equal(result.furanIndex, null);
  assert.ok(result.events.some(x => x.code === "CO_HIGH"));
  assert.equal(result.severity, "critical");
});

test("active process may produce experimental index, but only when inputs exist", () => {
  const active = evaluateLoT(sample({ furnace: 220, stack: 160 }), null);
  assert.equal(active.process, "PEMBAKARAN AKTIF");
  assert.equal(active.furanIndex, 16);
  const missingGas = evaluateLoT(sample({ furnace: 220, voc: null }), null);
  assert.equal(missingGas.furanIndex, null);
});

test("stale data are never evaluated", () => {
  const res = evaluateLoT(sample({ furnace: 220, stack: 180 }), null, undefined, false);
  assert.equal(res.furanIndex, null);
});

test("209 ppm reaches published module alarm; nonzero flag is not proof of fault", () => {
  const sensors = {cwt:{online:true,errors:0},ebyte:{online:true,ch4Connected:true,ch5Connected:true,errors:0},zeh100:{online:true,dataValid:true,warmupLike:false,flags:1,errors:0}};
  const packet = sample({furnace:95.4,stack:75.2,co:209,h2:10,voc:200,sensors});
  assert.equal(moduleExports.gasHealth(packet,true),"alarm");
  assert.equal(moduleExports.gasReading(packet,"co"),209);
  assert.equal(evaluateLoT(packet,null).furanIndex,80);
  assert.ok(!evaluateLoT(packet,null).rules.includes("FURAN_INPUT_FLAG_UNVERIFIED"));
  assert.equal(evaluateLoT({...packet,co:186,voc:72},null).furanIndex,57);
  assert.ok(!evaluateLoT(packet,null).events.some(x=>x.code==="GAS_FLAG_UNVERIFIED"));
  assert.ok(evaluateLoT(packet,null).events.some(x=>x.code==="CO_HIGH"));
  sensors.zeh100.flags=32;
  packet.co=10; packet.voc=20;
  assert.equal(moduleExports.gasHealth(packet,true),"ready");
  assert.equal(moduleExports.gasReading(packet,"co"),10);
  sensors.zeh100.online=false;
  assert.equal(moduleExports.gasHealth(packet,true),"offline");
  assert.equal(moduleExports.gasReading(packet,"co"),null);
  assert.equal(evaluateLoT(packet,null).furanIndex,null);
  sensors.zeh100.online=true; sensors.zeh100.dataValid=false; sensors.zeh100.warmupLike=true;
  assert.equal(moduleExports.gasHealth(packet,true),"warmup");
  assert.equal(moduleExports.gasReading(packet,"co"),null);
  assert.equal(evaluateLoT(packet,null).furanIndex,null);
});

test("all flag byte values leave raw data, alarm thresholds and LoT score unchanged", () => {
  const sensors = {cwt:{online:true,errors:0},ebyte:{online:true,ch4Connected:true,ch5Connected:true,errors:0},zeh100:{online:true,dataValid:true,warmupLike:false,flags:0,errors:0}};
  const packet = sample({furnace:95.4,stack:76,co:186,h2:40,voc:72,sensors});
  const baseline = JSON.stringify(evaluateLoT(packet,null));
  for (const flags of [null,...Array.from({length:256},(_,n)=>n)]) {
    sensors.zeh100.flags=flags;
    assert.equal(moduleExports.gasReading(packet,"co"),186);
    assert.equal(moduleExports.gasHealth(packet,true),"ready");
    assert.equal(JSON.stringify(evaluateLoT(packet,null)),baseline);
  }
});

test("auto mode never treats retained gas values as live during standby",()=>{
  const packet=sample({furnace:200,co:300,h2:0,voc:0,gasSampling:{state:"resting",powerOn:false,lastSample:{co:300,h2:0,voc:0}}});
  assert.equal(moduleExports.gasReading(packet,"co"),null);
  assert.equal(moduleExports.gasHealth(packet,true),"waiting");
  assert.equal(evaluateLoT(packet,null).furanIndex,null);
  assert.equal(evaluateLoT(packet,null).severity,"unknown");
});
