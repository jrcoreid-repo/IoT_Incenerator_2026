import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { createHmac,scryptSync } from "node:crypto";
import { resolve } from "node:path";
import { once } from "node:events";

async function availablePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Port unavailable");
  await new Promise(done => server.close(done));
  return address.port;
}
async function waitForReady(origin, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error("Next.js stopped before tests");
    try {
      const r = await fetch(origin + "/login", { redirect: "manual", signal: AbortSignal.timeout(3000) });
      if (r.status === 200) return;
    } catch { /* Server startup */ }
    await new Promise(resolve => setTimeout(resolve, 220));
  }
  throw new Error("Next.js was not ready");
}
function redirectTo(response, path) {
  assert.ok([301, 302, 303, 307, 308].includes(response.status), "Expected redirect, got HTTP " + response.status);
  const destination = response.headers.get("location");
  assert.ok(destination, "Redirect harus memiliki header Location.");
  assert.equal(new URL(destination, "http://127.0.0.1").pathname, path);
}
function findCookie(response) {
  const header = response.headers.get("set-cookie") ?? "";
  assert.match(header, /jr_admin=/);
  assert.match(header, /httponly/i);
  assert.match(header, /samesite=strict/i);
  return header.split(";")[0];
}

test("role-based admin/operator flow, persistent account actions, shared limits and auth protections", { timeout: 150000 }, async () => {
  const port = await availablePort();
  const origin = "http://127.0.0.1:" + port;
  const adminName = "integration-admin";
  const adminPassword = "IntegrationAdminStrongPassword2026!";
  const operatorName = "operator-testing";
  const operatorPassword = "NewOperatorPassphrase2026!";
  const operatorNewPassword = "OperatorResetPassphrase2026!";
  const secret = "integration-session-secret-is-very-long-and-randomized-for-tests";
  const ingestKey = "integration-telemetry-ingest-token-long-enough";
  const remoteKey = "integration-independent-remote-key-long-enough";
  const remoteDevice = "JRAIoT-test";
  const engineerId="integration-engineer",engineerPassword="IndependentEngineeringStrongPassword2026!",engineerSalt="ab".repeat(16);
  const engineerHash=scryptSync(engineerPassword,Buffer.from(engineerSalt,"hex"),64).toString("hex");

  // Mock the small subset of Upstash REST commands used by this integration.
  const counters = new Map();
  const strings = new Map();
  const hashes = new Map();
  const liveReadings = [];
  const archiveReadings = [];
  let lastArchivedMs = 0;
  const redisServer = createHttpServer(async (request, response) => {
    let raw = "";
    for await (const part of request) raw += part;
    try {
      const parts = JSON.parse(raw);
      const cmd = parts[0];
      let result = null;
      if (cmd === "EVAL" && parts[1].includes("ZREMRANGEBYSCORE")) {
        // Test double reproduces the atomic 10-second sampling + 7-day prune
        // described by the actual Lua script, without a real Upstash account.
        assert.equal(Number(parts[2]), 5, "Telemetry ingest uses five Redis keys");
        const args = parts.slice(3 + Number(parts[2]));
        const now = Number(args[0]);
        const serialized = args[1];
        const liveLimit = Number(args[2]);
        const interval = Number(args[3]);
        const retention = Number(args[5]);
        const temp=args[7];
        if(temp){const key=parts[7],previous=strings.get(key);if(!previous||JSON.parse(previous).receivedAt<JSON.parse(temp).receivedAt)strings.set(key,temp);}
        const gas = args[6];
        if (gas) {
          const key = parts[6];
          const previous = strings.get(key);
          if (!previous || JSON.parse(previous).measuredAt < JSON.parse(gas).measuredAt) strings.set(key, gas);
        }
        liveReadings.unshift(serialized);
        if (liveReadings.length > liveLimit) liveReadings.length = liveLimit;
        if (now - lastArchivedMs >= interval || now < lastArchivedMs) {
          archiveReadings.push({ score: now, value: serialized });
          lastArchivedMs = now;
          const cutoff = now - retention;
          for (let i = archiveReadings.length - 1; i >= 0; i--) {
            if (archiveReadings[i].score < cutoff) archiveReadings.splice(i, 1);
          }
          result = 1;
        } else result = 0;
      } else if (cmd === "EVAL" && parts[3]?.startsWith("adi:remote:status:")) {
        const [statusKey,pendingKey,lastKey]=parts.slice(3,3+Number(parts[2]));
        const args=parts.slice(3+Number(parts[2]));
        if(Number(parts[2])===2){
          const state=JSON.parse(args[0]),prev=JSON.parse(strings.get(statusKey)??"null");
          if(prev?.boot===state.boot){state.pollIntervalMs=state.seenAt-prev.seenAt;state.deliveredId=prev.deliveredId;state.deliveredAt=prev.deliveredAt;if(prev.ack===state.ack)state.ackAt=prev.ackAt;}
          if(state.ack!=="-"&&!state.ackAt)state.ackAt=state.seenAt;
          const c=strings.get(pendingKey);strings.delete(pendingKey);
          const command=c?JSON.parse(c):null;
          result=command&&command.boot===args[1]&&command.expiry>Number(args[2])?c:"";
          if(result){state.deliveredId=command.id;state.deliveredAt=state.seenAt;}
          strings.set(statusKey,JSON.stringify(state));
        }else{
          const s=JSON.parse(strings.get(statusKey)??"null");
          const prior=JSON.parse(strings.get(lastKey)??"null");
          if(!s||s.boot!==args[0]||Number(args[1])-s.seenAt>45000)result=0;
          else if(strings.has(pendingKey)||(prior&&prior.expiry>Number(args[2])&&prior.boot===s.boot&&prior.id!==s.ack))result=-1;
          else{strings.set(pendingKey,args[3]);strings.set(lastKey,args[3]);result=1;}
        }
      } else if (cmd === "EVAL") {
        const key = parts[3];
        const seconds = Number(parts[4]);
        const max = Number(parts[5]);
        const now = Date.now();
        const previous = counters.get(key);
        const expires = previous && previous.expires > now ? previous.expires : now + seconds * 1000;
        const count = previous && previous.expires > now ? previous.count + 1 : 1;
        counters.set(key, { count, expires });
        result = [Number(count <= max), count <= max ? 0 : Math.ceil((expires - now) / 1000)];
      } else if (cmd === "DEL") {
        result = Number(counters.delete(parts[1]) || strings.delete(parts[1]));
      } else if (cmd === "LRANGE") {
        result = liveReadings.slice(Number(parts[2]), Number(parts[3]) + 1);
      } else if (cmd === "ZRANGEBYSCORE") {
        const from = Number(parts[2]), to = Number(parts[3]);
        result = archiveReadings.filter(item => item.score >= from && item.score <= to)
          .sort((a, b) => a.score - b.score)
          .slice(Number(parts[5]), Number(parts[5]) + Number(parts[6])).map(item => item.value);
      } else if (cmd === "GET") {
        result = strings.get(parts[1]) ?? null;
      } else if (cmd === "SET") {
        strings.set(parts[1], parts[2]);
        result = "OK";
      } else if (cmd === "HGET") {
        result = hashes.get(parts[1])?.get(parts[2]) ?? null;
      } else if (cmd === "HSETNX") {
        const bucket = hashes.get(parts[1]) ?? new Map();
        hashes.set(parts[1], bucket);
        if (!bucket.has(parts[2])) { bucket.set(parts[2], parts[3]); result = 1; }
        else result = 0;
      } else if (cmd === "HSET") {
        const bucket = hashes.get(parts[1]) ?? new Map();
        hashes.set(parts[1], bucket);
        result = Number(!bucket.has(parts[2]));
        bucket.set(parts[2], parts[3]);
      } else if (cmd === "HGETALL") {
        result = Array.from(hashes.get(parts[1])?.entries() ?? []).flat();
      } else if (cmd === "HLEN") {
        result = hashes.get(parts[1])?.size ?? 0;
      } else {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Unsupported mock Redis command: " + cmd }));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ result }));
    } catch {
      response.writeHead(400);
      response.end(JSON.stringify({ error: "Invalid mock request" }));
    }
  });
  await new Promise((done, reject) => {
    redisServer.once("error", reject);
    redisServer.listen(0, "127.0.0.1", done);
  });
  const redisPort = redisServer.address().port;
  const child = spawn(process.execPath, [
    resolve("node_modules/next/dist/bin/next"), "start", "-p", String(port), "-H", "127.0.0.1"
  ], {
    cwd: process.cwd(),
    stdio: "ignore",
    env: {
      ...process.env,
      // Force the test server to use ONLY the ephemeral HTTP Redis mock.
      // Production .env.local may define REDIS_URL; without this override,
      // local TCP Redis takes precedence over the test's UPSTASH REST mock,
      // writing test telemetry and login counters into the live database.
      REDIS_URL: "",
      ADMIN_USERNAME: adminName,
      ADMIN_PASSWORD: adminPassword,
      SESSION_SECRET: secret,
      TELEMETRY_INGEST_KEY: ingestKey,
      JRAIOT_REMOTE_ENABLED:"1",JRAIOT_REMOTE_DEVICE_ID:remoteDevice,JRAIOT_REMOTE_KEY:remoteKey,
      JRAIOT_ENGINEER_ID:engineerId,JRAIOT_ENGINEER_SALT:engineerSalt,JRAIOT_ENGINEER_HASH:engineerHash,
      UPSTASH_REDIS_REST_URL: "http://127.0.0.1:" + redisPort,
      UPSTASH_REDIS_REST_TOKEN: "integration-redis-secret"
    }
  });

  const request = (path, options = {}) => fetch(origin + path, {
    redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(9000),
    ...options
  });
  const jsonRequest = (path, method, body, cookie = "") => request(path, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body)
  });
  try {
    await waitForReady(origin, child);

    redirectTo(await request("/"), "/login");
    redirectTo(await request("/admin"), "/login");
    const publicHostRedirect = await request("/admin", {
      headers: { Host: "adi-incinerator.live", "X-Forwarded-Host": "adi-incinerator.live" }
    });
    assert.equal(publicHostRedirect.headers.get("location"), "https://adi-incinerator.live/login");
    redirectTo(await request("/dashboard"), "/login");
    assert.equal((await request("/api/telemetry")).status, 401);
    assert.equal((await request("/api/users")).status, 403);
    assert.equal((await request("/api/thresholds")).status, 401);
    assert.equal((await request("/api/jraiot/admin")).status,403);
    assert.equal((await request("/api/jraiot/device",{method:"POST",headers:{Authorization:"Bearer "+ingestKey},body:"test"})).status,403);
    assert.equal((await jsonRequest("/api/users", "POST", { username: "intruder", password: "NoAccess123456!" })).status, 403);

    const loginPage = await request("/login");
    assert.equal(loginPage.status, 200);
    assert.match(await loginPage.text(), /name="format-detection"[^>]*telephone=no[^>]*date=no/);

    // Regression: phones access the dev server via its LAN IP, while Next.js
    // may normalize request.url to a loopback hostname. CSRF validation must
    // use the actual HTTP Host and not reject an honest browser Origin.
    const lanHost = "172.20.10.2:" + port;
    const lanLogin = await request("/api/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: lanHost,
        Origin: "http://" + lanHost,
        "Sec-Fetch-Site": "same-origin"
      },
      body: JSON.stringify({ username: adminName, password: adminPassword })
    });
    assert.equal(lanLogin.status, 200, "LAN login rejected: " + await lanLogin.clone().text());

    const spoofedOrigin = await request("/api/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: lanHost,
        Origin: "http://untrusted.example"
      },
      body: JSON.stringify({ username: adminName, password: adminPassword })
    });
    assert.equal(spoofedOrigin.status, 403);

    const crossSiteFetch = await request("/api/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: lanHost,
        Origin: "http://" + lanHost,
        "Sec-Fetch-Site": "cross-site"
      },
      body: JSON.stringify({ username: adminName, password: adminPassword })
    });
    assert.equal(crossSiteFetch.status, 403);

    const siblingOrigin = await request("/api/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: lanHost,
        Origin: "http://" + lanHost,
        "Sec-Fetch-Site": "same-site"
      },
      body: JSON.stringify({ username: adminName, password: adminPassword })
    });
    assert.equal(siblingOrigin.status, 403);

    assert.equal((await jsonRequest("/api/login", "POST", { username: adminName, password: "wrong" })).status, 401);
    assert.equal((await jsonRequest("/api/login", "POST", { username: adminName, password: adminPassword }, "")).status, 200);
    const adminLogin = await jsonRequest("/api/login", "POST", { username: adminName, password: adminPassword });
    assert.equal(adminLogin.status, 200);
    const adminBody = await adminLogin.json();
    assert.equal(adminBody.role, "admin");
    assert.equal(adminBody.redirectTo, "/admin");
    const adminCookie = findCookie(adminLogin);
    // Remote path: separate credentials, boot-bound one-time command, acknowledgment.
    const lockedPage=await request("/admin/control-panel",{headers:{cookie:adminCookie}});
    assert.equal(lockedPage.status,200);
    assert.match(await lockedPage.text(),/Engineering Access/);
    assert.equal((await request("/api/jraiot/admin",{headers:{cookie:adminCookie}})).status,403);
    assert.equal((await jsonRequest("/api/jraiot/admin","POST",{action:"on",password:engineerPassword},adminCookie)).status,403);
    assert.equal((await jsonRequest("/api/jraiot/engineering","POST",{id:engineerId,password:adminPassword},adminCookie)).status,401);
    assert.equal((await request("/api/jraiot/engineering",{method:"POST",headers:{cookie:adminCookie,"Content-Type":"application/json","Sec-Fetch-Site":"cross-site"},body:JSON.stringify({id:engineerId,password:engineerPassword})})).status,403);
    const unlock=await jsonRequest("/api/jraiot/engineering","POST",{id:engineerId,password:engineerPassword},adminCookie);
    assert.equal(unlock.status,200);
    const engineeringHeader=unlock.headers.get("set-cookie")??"";
    assert.match(engineeringHeader,/jr_engineering=/);assert.match(engineeringHeader,/httponly/i);assert.match(engineeringHeader,/samesite=strict/i);
    const engineeringCookie=engineeringHeader.split(";")[0];
    const consoleCookie=adminCookie+"; "+engineeringCookie;
    const otherAdmin=await jsonRequest("/api/login","POST",{username:adminName,password:adminPassword});
    assert.equal((await request("/api/jraiot/admin",{headers:{cookie:findCookie(otherAdmin)+"; "+engineeringCookie}})).status,403);
    assert.equal((await request("/admin/control-panel",{headers:{cookie:consoleCookie}})).status,200);
    const remoteBoot="a".repeat(32);
    const remotePoll=(ack="-",result="none",boot=remoteBoot,device=remoteDevice)=>request("/api/jraiot/device",{method:"POST",headers:{Authorization:"Bearer "+remoteKey,"Content-Type":"text/plain"},body:[device,boot,ack,result,"auto","1","0"].join("|")});
    const sendRemote=(action,password=engineerPassword)=>jsonRequest("/api/jraiot/admin","POST",{action,password},consoleCookie);
    assert.equal((await sendRemote("on")).status,409);
    assert.equal((await remotePoll("-","none",remoteBoot,"wrong-device")).status,400);
    assert.equal((await remotePoll()).status,204);
    const extendedPoll=await request("/api/jraiot/device",{method:"POST",headers:{Authorization:"Bearer "+remoteKey,"Content-Type":"text/plain"},body:[remoteDevice,remoteBoot,"-","none","auto","1","0","1.1.1","1234","-72","182","204","120000"].join("|")});
    assert.equal(extendedPoll.status,204);
    const metricsResponse=await request("/api/jraiot/admin",{headers:{cookie:consoleCookie}});
    const metrics=(await metricsResponse.json()).state.metrics;
    assert.equal(metrics.httpMs,182);assert.equal(metrics.rssiDbm,-72);assert.equal(metrics.firmware,"1.1.1");
    const ioPoll=async(values)=>request("/api/jraiot/device",{method:"POST",headers:{Authorization:"Bearer "+remoteKey,"Content-Type":"text/plain"},body:[remoteDevice,remoteBoot,"-","none","auto","1","0","1.1.1","1234","-72","182","204","120000",...values].join("|")});
    assert.equal((await ioPoll(["0","1","1234","900"])).status,204);
    const ioRead=await request("/api/jraiot/admin",{headers:{cookie:consoleCookie}});
    assert.deepEqual((await ioRead.json()).state.io,{do2Coil:false,di1Raw:1,ai1Raw:1234,ai1MilliVolts:900});
    assert.equal((await ioPoll(["0","0","4096","900"])).status,400);
    assert.equal((await ioPoll(["-","-","-","-"])).status,204);
    assert.equal((await sendRemote("off")).status,409);
    assert.equal((await sendRemote("on","wrong")).status,401);
    assert.equal((await sendRemote("on",adminPassword)).status,401);
    assert.equal((await request("/api/jraiot/admin",{method:"POST",headers:{cookie:adminCookie,"Content-Type":"application/json","Sec-Fetch-Site":"cross-site"},body:JSON.stringify({action:"on",password:adminPassword})})).status,403);
    const queued=await sendRemote("on");assert.equal(queued.status,200);
    const {id:commandId}=await queued.json();
    assert.equal((await sendRemote("auto")).status,409);
    const cmd=await remotePoll();assert.equal(cmd.status,200);
    assert.match(await cmd.text(),new RegExp("^"+commandId+"\\|"+remoteBoot+"\\|[0-9]+\\|on\\|300$"));
    assert.equal((await remotePoll()).status,204);
    assert.equal((await remotePoll(commandId,"applied")).status,204);
    const remoteRead=await request("/api/jraiot/admin",{headers:{cookie:consoleCookie}});
    assert.equal(remoteRead.status,200);const remoteState=(await remoteRead.json()).state;assert.equal(remoteState.ack,commandId);assert.ok(remoteState.ackAt>=remoteState.deliveredAt);assert.equal(remoteState.deliveredId,commandId);
    assert.equal((await sendRemote("auto")).status,200);
    assert.equal((await remotePoll("-","none","b".repeat(32))).status,204);
    assert.equal((await request("/api/jraiot/engineering",{method:"DELETE",headers:{cookie:consoleCookie}})).status,200);
    assert.equal((await request("/api/jraiot/admin",{headers:{cookie:consoleCookie}})).status,403);

    redirectTo(await request("/", { headers: { cookie: adminCookie } }), "/admin");
    redirectTo(await request("/login", { headers: { cookie: adminCookie } }), "/admin");
    redirectTo(await request("/dashboard", { headers: { cookie: adminCookie } }), "/admin");
    assert.equal((await request("/admin", { headers: { cookie: adminCookie } })).status, 200);
    assert.equal((await request("/api/telemetry", { headers: { cookie: adminCookie } })).status, 200);
    assert.equal((await request("/api/history?days=1")).status, 401);
    assert.equal((await request("/api/history/export?days=1")).status, 401);
    assert.equal((await request("/api/history?days=8", { headers: { cookie: adminCookie } })).status, 400);
    assert.equal((await request("/api/history?days=0", { headers: { cookie: adminCookie } })).status, 400);
    const longStart = new Date(Date.now() - 8 * 86400000).toISOString();
    const longEnd = new Date().toISOString();
    assert.equal((await request("/api/history?from=" + encodeURIComponent(longStart) + "&to=" + encodeURIComponent(longEnd), { headers: { cookie: adminCookie } })).status, 400);

    // Log each 3s-or-faster telemetry upload to LIVE, but only one historical
    // sample per 10 seconds, with 7-day cleanup.
    const oldTime = Date.now() - 8 * 86400000;
    archiveReadings.push({ score: oldTime, value: JSON.stringify({
      deviceId: "ARCHIVE-EXPIRED", receivedAt: new Date(oldTime).toISOString(),
      furnace: 42, stack: null, ambient: null, humidity: null,
      co: null, h2: null, voc: null, smoke: null
    }) });
    const ingest = (temperature) => request("/api/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + ingestKey },
      body: JSON.stringify({ deviceId: "ESP32-TEST-01", furnace: temperature, co: 12 })
    });
    assert.equal((await ingest(120)).status, 201);
    assert.equal((await ingest(121)).status, 201);
    assert.equal((await ingest(122)).status, 201);
    assert.equal(liveReadings.length, 3);
    assert.equal(archiveReadings.length, 1, "Only one 10-second sample must be stored; expired sample pruned");

    const selected = await request("/api/history?days=1", { headers: { cookie: adminCookie } });
    assert.equal(selected.status, 200);
    const summary = await selected.json();
    assert.equal(summary.total, 1);
    assert.equal(summary.history.length, 1);
    assert.equal(summary.sampledEverySeconds, 10);
    assert.equal(summary.retentionDays, 7);
    const exported = await request("/api/history/export?days=1", { headers: { cookie: adminCookie } });
    assert.equal(exported.status, 200);
    assert.ok((exported.headers.get("content-type") ?? "").includes("text/csv"));
    assert.ok((exported.headers.get("content-type") ?? "").includes("text/csv"));
    const csv = await exported.text();
    assert.match(csv, /received_at_utc,device_id,furnace/);
    assert.match(csv, /ESP32-TEST-01/);
    assert.equal(csv.trim().split(String.fromCharCode(10)).length, 2, "CSV includes header plus one sample");

    const badOrigin = await request("/api/users", {
      method: "POST",
      headers: { "Content-Type": "application/json", origin: "https://attacker.example", cookie: adminCookie },
      body: JSON.stringify({ username: "attacker", password: "NoAccess123456!" })
    });
    assert.equal(badOrigin.status, 403);
    assert.equal((await request("/api/users", { headers: { cookie: adminCookie } })).status, 200);

    const created = await jsonRequest("/api/users", "POST", { username: operatorName, password: operatorPassword }, adminCookie);
    assert.equal(created.status, 201, await created.text());
    assert.equal((await jsonRequest("/api/users", "POST", { username: operatorName, password: operatorPassword }, adminCookie)).status, 409);
    const list = await (await request("/api/users", { headers: { cookie: adminCookie } })).json();
    assert.equal(list.users.length, 1);
    assert.equal(list.users[0].role, "operator");
    assert.equal(list.users[0].active, true);
    assert.equal(JSON.stringify(list).includes(operatorPassword), false);
    assert.equal(JSON.stringify(list).includes("passwordHash"), false);

    const operatorLogin = await jsonRequest("/api/login", "POST", { username: operatorName, password: operatorPassword });
    assert.equal(operatorLogin.status, 200, await operatorLogin.clone().text());
    const operatorBody = await operatorLogin.clone().json().catch(() => null);
    assert.equal(operatorBody?.redirectTo, "/dashboard");
    const operatorCookie = findCookie(operatorLogin);
    assert.equal((await request("/api/jraiot/admin",{headers:{cookie:operatorCookie}})).status,403);
    assert.equal((await jsonRequest("/api/jraiot/admin","POST",{action:"on",password:adminPassword},operatorCookie)).status,403);
    redirectTo(await request("/", { headers: { cookie: operatorCookie } }), "/dashboard");
    redirectTo(await request("/admin", { headers: { cookie: operatorCookie } }), "/dashboard");
    assert.equal((await request("/dashboard", { headers: { cookie: operatorCookie } })).status, 200);
    assert.equal((await request("/api/telemetry", { headers: { cookie: operatorCookie } })).status, 200);
    assert.equal((await request("/api/history?days=1", { headers: { cookie: operatorCookie } })).status, 200);
    const operatorExport = await request("/api/history/export?days=1", { headers: { cookie: operatorCookie } });
    assert.equal(operatorExport.status, 200);
    assert.ok((operatorExport.headers.get("content-type") ?? "").includes("text/csv"));
    const operatorCsv = await operatorExport.text();
    assert.ok(operatorCsv.includes("ESP32-TEST-01"));
    assert.equal(operatorCsv, csv, "Admin and Operator must export the same source data");

    // Legacy telemetry and the future auto sampling contract use the same endpoint.
    const postGas = body => request("/api/telemetry", {
      method:"POST", headers:{"Content-Type":"application/json",Authorization:"Bearer "+ingestKey},
      body:JSON.stringify(body)
    });
    const readGas = async () => {
      const response=await request("/api/telemetry",{headers:{cookie:adminCookie}});
      assert.equal(response.status,200);
      return response.json();
    };
    const oldPacket={deviceId:"ESP32-TEST-01",furnace:120,co:12,h2:0,voc:3};
    assert.equal((await postGas(oldPacket)).status,201);
    let gasResponse=await readGas();
    assert.equal(gasResponse.latest.co,12);
    assert.equal(gasResponse.lastGasSample.co,12);
    const measuredAt=new Date(Date.now()-60000).toISOString();
    const autoPacket={deviceId:"ESP32-AUTO-TEST",furnace:200,co:88,h2:2,voc:4,
      gasSampling:{mode:"auto",state:"resting",powerOn:false,combustionActive:true,
        cycleIntervalSec:600,samplingDurationSec:60,warmupElapsedSec:120,retryCount:0,
        lastSample:{co:88,h2:2,voc:4,sampleCount:20,measuredAt},nextSampleAt:null}};
    assert.equal((await postGas(autoPacket)).status,201);
    gasResponse=await readGas();
    assert.equal(gasResponse.latest.co,null,"Retained values must not become live readings");
    assert.equal(gasResponse.latest.gasSampling.state,"resting");
    assert.equal(gasResponse.lastGasSample.co,88);
    assert.equal(gasResponse.lastGasSample.measuredAt,measuredAt);
    const validSensors={cwt:{online:true,errors:0},ebyte:{online:true,ch4Connected:true,ch5Connected:true,errors:0},zeh100:{online:true,dataValid:true,warmupLike:false,flags:0,errors:0}};
    const activePacket={...autoPacket,gasModuleC:42,sensors:validSensors,gasSampling:{...autoPacket.gasSampling,state:"sampling",powerOn:true}};
    assert.equal((await postGas(activePacket)).status,201);
    gasResponse=await readGas();
    assert.equal(gasResponse.lastGasTemperature.valueC,42);
    const tempAt=gasResponse.lastGasTemperature.receivedAt;
    assert.equal(tempAt,gasResponse.latest.receivedAt);
    assert.equal((await postGas({...autoPacket,gasModuleC:99,sensors:validSensors})).status,201);
    gasResponse=await readGas();
    assert.equal(gasResponse.latest.gasModuleC,null);
    assert.equal(gasResponse.lastGasTemperature.valueC,42);
    assert.equal(gasResponse.lastGasTemperature.receivedAt,tempAt);
    // The cache must survive even when the last sample is no longer in the live window.
    liveReadings.length=0;
    assert.equal((await postGas({...autoPacket,gasSampling:{...autoPacket.gasSampling,state:"standby",combustionActive:false,lastSample:null}})).status,201);
    gasResponse=await readGas();
    assert.equal(gasResponse.latest.gasSampling.state,"standby");
    assert.equal(gasResponse.latest.co,null);
    assert.equal(gasResponse.lastGasSample.measuredAt,measuredAt);
    assert.equal(gasResponse.lastGasSample.co,88);
    assert.equal(gasResponse.lastGasTemperature.valueC,42);
    assert.equal(gasResponse.lastGasTemperature.receivedAt,tempAt);
    assert.equal((await postGas({...autoPacket,gasSampling:{...autoPacket.gasSampling,powerOn:true}})).status,400);
    const newMeasuredAt=new Date(Date.now()-1000).toISOString();
    const averaged={...autoPacket,gasSampling:{...autoPacket.gasSampling,lastSample:{...autoPacket.gasSampling.lastSample,measuredAt:newMeasuredAt,gasModuleC:43.25}}};
    assert.equal((await postGas(averaged)).status,201);
    gasResponse=await readGas();
    assert.equal(gasResponse.latest.gasModuleC,null);
    assert.equal(gasResponse.lastGasSample.gasModuleC,43.25);
    assert.equal(gasResponse.lastGasSample.measuredAt,newMeasuredAt);


    assert.equal((await request("/api/users", { headers: { cookie: operatorCookie } })).status, 403);
    assert.equal((await jsonRequest("/api/users", "POST", { username: "backdoor", password: "NoAccess123456!" }, operatorCookie)).status, 403);
    assert.equal((await jsonRequest("/api/users/" + operatorName, "PATCH", { action: "disable" }, operatorCookie)).status, 403);

    const defaults = await (await request("/api/thresholds", { headers: { cookie: operatorCookie } })).json();
    assert.equal(defaults.thresholds.activeTemp, 180);
    const edited = { ...defaults.thresholds, activeTemp: 210, transitionTemp: 110 };
    assert.equal((await jsonRequest("/api/thresholds", "PUT", edited, operatorCookie)).status, 403);
    assert.equal((await jsonRequest("/api/thresholds", "PUT", edited, adminCookie)).status, 200);
    const shared = await (await request("/api/thresholds", { headers: { cookie: operatorCookie } })).json();
    assert.equal(shared.thresholds.activeTemp, 210);

    const reset = await jsonRequest("/api/users/" + operatorName, "PATCH", { action: "reset-password", password: operatorNewPassword }, adminCookie);
    assert.equal(reset.status, 200);
    assert.equal((await request("/api/telemetry", { headers: { cookie: operatorCookie } })).status, 401);
    assert.equal((await request("/api/history/export?days=1", { headers: { cookie: operatorCookie } })).status, 401);
    const revokedPage = await request("/dashboard", { headers: { cookie: operatorCookie } });
    if ([301, 302, 303, 307, 308].includes(revokedPage.status)) {
      redirectTo(revokedPage, "/login");
    } else {
      // Next.js App Router may return HTTP 200 with an RSC redirect in its HTML
      // after the initial response has already started streaming.
      assert.equal(revokedPage.status, 200);
      const html = await revokedPage.text();
      assert.match(html, /NEXT_REDIRECT|__next-page-redirect|url=\\?\/login/i);
      assert.doesNotMatch(html, /Manajemen Pengguna|Khusus pengelola/);
    }
    assert.equal((await jsonRequest("/api/login", "POST", { username: operatorName, password: operatorPassword })).status, 401);
    const newLogin = await jsonRequest("/api/login", "POST", { username: operatorName, password: operatorNewPassword });
    assert.equal(newLogin.status, 200);
    const newCookie = findCookie(newLogin);
    assert.equal((await request("/api/telemetry", { headers: { cookie: newCookie } })).status, 200);

    const disable = await jsonRequest("/api/users/" + operatorName, "PATCH", { action: "disable" }, adminCookie);
    assert.equal(disable.status, 200);
    assert.equal((await request("/api/telemetry", { headers: { cookie: newCookie } })).status, 401);
    assert.equal((await jsonRequest("/api/login", "POST", { username: operatorName, password: operatorNewPassword })).status, 401);
    const enable = await jsonRequest("/api/users/" + operatorName, "PATCH", { action: "enable" }, adminCookie);
    assert.equal(enable.status, 200);
    const enabledLogin = await jsonRequest("/api/login", "POST", { username: operatorName, password: operatorNewPassword });
    assert.equal(enabledLogin.status, 200);

    const [payload, signature] = adminCookie.slice("jr_admin=".length).split(".");
    const malformed = "jr_admin=" + payload + "." + (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    redirectTo(await request("/admin", { headers: { cookie: malformed } }), "/login");
    assert.equal((await request("/api/telemetry", { headers: { cookie: malformed } })).status, 401);
    const expiredOperatorPayload = Buffer.from(payload, "base64url").toString("utf8");
    const claim = JSON.parse(expiredOperatorPayload);
    const signedOperatorPayload = Buffer.from(JSON.stringify({ ...claim, role: "operator", sv: 1 })).toString("base64url");
    const forgedSignature = createHmac("sha256", secret).update(signedOperatorPayload).digest("base64url");
    const forgedOperatorCookie = "jr_admin=" + signedOperatorPayload + "." + forgedSignature;
    redirectTo(await request("/admin", { headers: { cookie: forgedOperatorCookie } }), "/dashboard");
    assert.equal((await request("/api/users", { headers: { cookie: forgedOperatorCookie } })).status, 403);

    assert.equal((await jsonRequest("/api/telemetry", "POST", { deviceId: "TEST", furnace: 80 })).status, 401);
    assert.equal((await request("/api/logout", { method: "POST", headers: { origin: "https://attacker.example", cookie: adminCookie } })).status, 403);
    const logout = await request("/api/logout", { method: "POST", headers: { cookie: adminCookie } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /jr_admin=;/);

    for (let i = 0; i < 8; i++) {
      const response = await jsonRequest("/api/login", "POST", { username: adminName, password: "bad-password" });
      assert.equal(response.status, 401);
    }
    const blocked = await jsonRequest("/api/login", "POST", { username: adminName, password: adminPassword });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  } finally {
    child.kill("SIGTERM");
    await new Promise(done => {
      if (child.exitCode !== null) return done();
      child.once("exit", done);
      setTimeout(done, 5000).unref();
    });
    await new Promise(done => redisServer.close(done));
  }
});
