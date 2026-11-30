/*
  ADI Smart Incinerator — JRAIoT v1.1.1 remote maintenance candidate.
  Built on field-validated v0.7.4 read-only Modbus + WDI timing.
  CH4 = CEROBONG (stack), CH5 = TUNGKU (furnace).
  DO1 exclusively controls ZEH100 supply via COM-NC; no combustion control.
  WARNING: GPIO3 is WORK/WDI AND UART0 RX. Never connect USB-TTL TX to GPIO3
  while firmware runs. Do not call Serial.begin().
*/
#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <esp_timer.h>
#include <driver/gpio.h>
#include <esp_system.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/queue.h>
#include <time.h>
#include <math.h>
#include <cstring>
#include <cstdio>
#include <Preferences.h>
#include "config.h"
#include "ca_roots.h"
#include "gas_state.h"

const char* AP_SSID = DIAG_AP_SSID;
const char* AP_PASSWORD = DIAG_AP_PASSWORD;
const uint32_t POLL_INTERVAL_MS = 3000;
const uint32_t SEND_INTERVAL_MS = 10000;
const uint32_t WIFI_RETRY_MS = 10000;
const uint32_t HTTP_TIMEOUT_MS = 5000; // Network task only, never blocks sensor poll.
const size_t TELEMETRY_PACKET_CAPACITY = 2048;
#ifndef JRAIOT_REMOTE_ENABLED
#define JRAIOT_REMOTE_ENABLED 0
#endif
#ifndef JRAIOT_REMOTE_URL
#define JRAIOT_REMOTE_URL "https://adi-incinerator.live/api/jraiot/device"
#endif
#ifndef JRAIOT_REMOTE_KEY
#define JRAIOT_REMOTE_KEY ""
#endif
// Local commissioning only, not remotely writable. Requires independent continuous safety monitoring.
#ifndef JRAIOT_MAINTENANCE_OFF_ALLOWED
#define JRAIOT_MAINTENANCE_OFF_ALLOWED 0
#endif
#ifndef JRAIOT_RESEARCH_FIXED_CYCLE
#define JRAIOT_RESEARCH_FIXED_CYCLE 0
#endif
#if JRAIOT_RESEARCH_FIXED_CYCLE && !JRAIOT_MAINTENANCE_OFF_ALLOWED
#error Fixed research schedule requires local commissioning of independent continuous gas monitoring
#endif
struct RemoteCommand { char id[33]; char action[12]; unsigned long expiry; unsigned int seconds; };
struct RemoteStatus { char ack[33]; char result[16]; char mode[12]; bool power; int8_t do2Coil=-1,di1Raw=-1; int ai1Raw=-1,ai1MilliVolts=-1; };
QueueHandle_t remoteQueue=nullptr;
portMUX_TYPE remoteMux=portMUX_INITIALIZER_UNLOCKED;
RemoteStatus remoteStatus={{0},"none","auto",true};
char remoteBoot[33]={};
char appliedId[33]={};
uint8_t manualMode=0; // 0 auto, 1 timed ON, 2 timed OFF, 3 restart
uint32_t manualAt=0,manualMs=0;
uint8_t invalidRun=0;

struct TelemetryPacket {
  char body[TELEMETRY_PACKET_CAPACITY];
};
QueueHandle_t telemetryQueue = nullptr;
TaskHandle_t telemetryTaskHandle = nullptr;
uint32_t lastSendAt = 0, lastWiFiAttemptAt = 0;
portMUX_TYPE txMux = portMUX_INITIALIZER_UNLOCKED;
uint32_t txOK = 0, txError = 0;
int lastHttpStatus = 0;
bool ntpConfigured = false; // Only accessed by network task.
// Shared proof of an HTTPS ingest attempt started on the candidate network.
uint32_t wifiTrialGeneration=0,wifiVerifiedGeneration=0;
char wifiTrialExpected[33]={};

void recordPost(int status) {
  portENTER_CRITICAL(&txMux);
  lastHttpStatus = status;
  if (status == 201) ++txOK;
  else ++txError;
  portEXIT_CRITICAL(&txMux);
}

const uint32_t MODBUS_TIMEOUT_MS = 1200; // Increased margin for ZEH100
const uint32_t INTER_SENSOR_MS = 250;
const uint32_t BOOT_SETTLE_MS = 5000;
constexpr int RS485_TX=32, RS485_RX=33, RS485_EN=12, WORK_WDI=3;
constexpr uint8_t ZEH_ID=1, EBYTE_ID=2, CWT_ID=3;

HardwareSerial bus(1);
WebServer server(80);
esp_timer_handle_t heartbeatTimer = nullptr;

// State controls LED/WDI cadence. Pulse is always maintained.
// 0 boot: 100ms high/100ms low; 1 healthy: 100ms high/900ms low;
// 2 degraded: 100ms high/300ms low.
// WDI sees HIGH -> LOW every 0.2/1.0/0.4 seconds respectively.
// Adaptive blink reports status; not a safety-rated watchdog.
// These cadences are an engineering TEST, not independently certified.
volatile uint8_t heartbeatMode=0;
volatile uint8_t hbTicks=0;
volatile bool hbLevel=false;
void heartbeatCallback(void*) {
  const uint8_t mode=heartbeatMode;
  const uint8_t totalTicks=(mode==1)?10:((mode==2)?4:2);
  if (++hbTicks >= totalTicks) hbTicks=0;
  // High for first 100ms, then low; definite falling edge each cycle.
  bool high = (hbTicks==0);
  if (high != hbLevel) {
    hbLevel=high;
    gpio_set_level(static_cast<gpio_num_t>(WORK_WDI), high ? 1 : 0);
  }
}

struct Stats {
  bool online=false;
  uint32_t ok=0;
  uint32_t err=0;
  uint32_t lastOK=0;
};
Stats cwt, ebyte, zeh;
float ambientC=NAN, humidity=NAN, ch4C=NAN, ch5C=NAN, gasModuleC=NAN;
bool ch4Valid=false, ch5Valid=false;
uint16_t coPPM=0, h2PPM=0, vocPPM=0;
uint8_t gasFlags=0;
bool gasDataValid=false;
bool gasWarmupLike=false;
uint32_t gasReadyFrames=0;
uint32_t polls=0, lastPoll=0;
esp_reset_reason_t bootReason;

// Explicit opt-in after dry relay/contact testing. Legacy continuous mode otherwise.
#ifndef ADI_AUTO_SAMPLE
#define ADI_AUTO_SAMPLE 0
#endif
// Optional all-day sampling: ignore only combustion standby, not fault/alarm guards.
#ifndef ADI_AUTO_SAMPLE_ALWAYS
#define ADI_AUTO_SAMPLE_ALWAYS 0
#endif
#ifndef ADI_RELAY_BENCH_TEST
#define ADI_RELAY_BENCH_TEST 0
#endif
#if ADI_AUTO_SAMPLE && ADI_RELAY_BENCH_TEST
#error Select only one relay mode
#endif
constexpr int RELAY_DATA=4, RELAY_CLK=15, RELAY_LATCH=2;
constexpr uint8_t DO1_MASK=1u<<1; // SN74HC595 Q1; DO2 Q2 remains zero.
// Only the original ESP32 EG118 hardware profile uses these input pins.
// Read-only: no internal pull resistors, no changes to relay or safety logic.
#if CONFIG_IDF_TARGET_ESP32
constexpr int DI1_PIN=39,AI1_PIN=35;
#endif
int8_t reportedDO2=-1,reportedDI1=-1;
int reportedAI1=-1,reportedAI1mV=-1;
void samplePhysicalInputs(){
#if CONFIG_IDF_TARGET_ESP32
  reportedDI1=digitalRead(DI1_PIN)==HIGH?1:0;
  uint32_t sum=0,mv=0;
  for(int i=0;i<8;i++){sum+=analogRead(AI1_PIN);mv+=analogReadMilliVolts(AI1_PIN);}
  reportedAI1=(sum+4)/8;reportedAI1mV=(mv+4)/8;
#endif
}
constexpr uint32_t CYCLE_MS=600000, WARM_MIN_MS=180000, WARM_TIMEOUT_MS=300000,
  SAMPLE_MS=60000, RECOVERY_OFF_MS=10000, COOL_MS=600000, ALARM_CLEAR_MS=60000;
constexpr uint8_t MAX_RETRIES=2, MIN_SAMPLES=15;
GasState gasState=GasState::Warming;
bool gasPowerOn=true, combustionActive=true, combustionKnown=false, cooling=false, alarmHold=false, alarmClearing=false;
bool readySeen=false, rawFrameSeen=false;
uint32_t stateAt=0, powerAt=0, cycleAt=0, coolAt=0, clearAt=0, readyElapsed=0;
uint32_t rawZeroFrames=0, recoveryTotal=0, sampleCount=0, failedCycles=0;
uint8_t retries=0;
uint32_t sums[3]={}, maxima[3]={}, minima[3]={};
double moduleTempSum=0;
uint32_t moduleTempCount=0;
uint8_t lastRaw[8]={};
struct GasResult { bool valid=false; double co=0,h2=0,voc=0,moduleTempMean=NAN; uint32_t count=0; time_t measuredAt=0; } lastSample;
bool forceSend=false;
const char* stateName() {
  switch(gasState) {
    case GasState::Standby:return "standby";
    case GasState::Warming:return "warming_up";
    case GasState::Sampling:return "sampling";
    case GasState::Resting:return "resting";
    case GasState::Recovering:return "recovering";
    default:return "fault";
  }
}
bool elapsed(uint32_t now,uint32_t start,uint32_t duration) { return uint32_t(now-start)>=duration; }
void writeRelay(bool sensorOn) {
  digitalWrite(RELAY_LATCH,LOW);
  shiftOut(RELAY_DATA,RELAY_CLK,MSBFIRST,sensorOn?0:DO1_MASK);
  digitalWrite(RELAY_LATCH,HIGH);
  reportedDO2=0; // Q2 command bit written low; not physical contact feedback.
}
void resetGasReadings() {
  zeh.online=false; gasDataValid=false; gasWarmupLike=false; gasReadyFrames=0;
  gasModuleC=NAN; gasFlags=0; rawFrameSeen=false; readySeen=false; readyElapsed=0;
}
void setGasPower(bool on,uint32_t now) {
  if(gasPowerOn==on) return;
  writeRelay(on); gasPowerOn=on; resetGasReadings();
  if(on) powerAt=now;
}
void enterGasState(GasState next,uint32_t now) {
  if(gasState!=next) forceSend=true;
  gasState=next;stateAt=now;
}
void clearSamples() {
  sampleCount=0;moduleTempSum=0;moduleTempCount=0;invalidRun=0;
  for(int i=0;i<3;i++){sums[i]=maxima[i]=0;minima[i]=65535;}
}
void startCycle(uint32_t now) {
  cycleAt=now;retries=0;clearSamples();
  setGasPower(true,now);resetGasReadings();powerAt=now;
  enterGasState(GasState::Warming,now);
}
void failCycle(uint32_t now) {
  failedCycles++;clearSamples();setGasPower(true,now);
  enterGasState(GasState::Fault,now); // Fail ON; no endless automatic power cycling.
}
void retryGas(uint32_t now) {
  if(manualMode==1 || (alarmHold&&!JRAIOT_RESEARCH_FIXED_CYCLE) || retries>=MAX_RETRIES || elapsed(now,cycleAt,CYCLE_MS-RECOVERY_OFF_MS-WARM_MIN_MS-SAMPLE_MS)) {failCycle(now);return;}
  retries++;recoveryTotal++;clearSamples();setGasPower(false,now);
  enterGasState(GasState::Recovering,now);
}
bool numericalAlarm() {
  return gasDataValid && (coPPM>=50 || vocPPM>=75 || h2PPM>=200 || gasModuleC>=65);
}
void updateCombustion(uint32_t now) {
  combustionKnown=ebyte.online && ch5Valid && ch4Valid;
  if(!combustionKnown){combustionActive=true;cooling=false;return;}
  if(ch5C>=90 || ch4C>=90){combustionActive=true;cooling=false;return;}
  if(ch5C<70 && ch4C<70){
    if(!cooling){cooling=true;coolAt=now;}
    if(elapsed(now,coolAt,COOL_MS)) combustionActive=false;
  } else cooling=false;
}
void accumulateGas() {
  const uint16_t values[]={coPPM,h2PPM,vocPPM};
  for(int i=0;i<3;i++){sums[i]+=values[i];if(values[i]>maxima[i])maxima[i]=values[i];if(values[i]<minima[i])minima[i]=values[i];}
  if(isfinite(gasModuleC)&&gasModuleC>=-50&&gasModuleC<=150){moduleTempSum+=gasModuleC;moduleTempCount++;}
  sampleCount++;
}
bool completeSample() {
  const time_t utc=time(nullptr);
  if(sampleCount<MIN_SAMPLES || utc<1700000000) return false;
  lastSample.valid=true;lastSample.count=sampleCount;lastSample.measuredAt=utc;
  lastSample.co=double(sums[0])/sampleCount;lastSample.h2=double(sums[1])/sampleCount;lastSample.voc=double(sums[2])/sampleCount;
  // Same complete 60s window and frames as the gas averages; omit if any temperature is invalid.
  lastSample.moduleTempMean=moduleTempCount==sampleCount?moduleTempSum/sampleCount:NAN;
  forceSend=true;return true;
}
void reportRemote(const char* id,const char* result) {
  portENTER_CRITICAL(&remoteMux);
  if(id) snprintf(remoteStatus.ack,sizeof(remoteStatus.ack),"%s",id);
  if(result) snprintf(remoteStatus.result,sizeof(remoteStatus.result),"%s",result);
  snprintf(remoteStatus.mode,sizeof(remoteStatus.mode),"%s",manualMode==1?"on":manualMode==2?"off":manualMode==3?"restart":"auto");
  remoteStatus.power=gasPowerOn;
  remoteStatus.do2Coil=reportedDO2;remoteStatus.di1Raw=reportedDI1;remoteStatus.ai1Raw=reportedAI1;remoteStatus.ai1MilliVolts=reportedAI1mV;
  portEXIT_CRITICAL(&remoteMux);
}
bool localOffAllowed() {
  // Local permission is an installation assertion, not a live independent interlock.
  // Do not enable at a site without independent continuous gas protection.
  return JRAIOT_MAINTENANCE_OFF_ALLOWED && combustionKnown && !combustionActive &&
    ch4Valid && ch5Valid && ch4C<70 && ch5C<70 && !alarmHold;
}
void applyRemote(uint32_t now) {
  RemoteCommand c={};
  if(!remoteQueue || xQueueReceive(remoteQueue,&c,0)!=pdTRUE)return;
  if(strcmp(appliedId,c.id)==0)return;
  snprintf(appliedId,sizeof(appliedId),"%s",c.id);
  if(time(nullptr)<1700000000 || time(nullptr)>=(time_t)c.expiry || !ADI_AUTO_SAMPLE || ADI_RELAY_BENCH_TEST){
    reportRemote(c.id,"rejected");return;
  }
  if(strcmp(c.action,"auto")==0){
    if(manualMode){manualMode=0;startCycle(now);}
  }else if(strcmp(c.action,"on")==0 && c.seconds>=30 && c.seconds<=300){
    manualMode=1;manualAt=now;manualMs=c.seconds*1000UL;
    if(!gasPowerOn || gasState==GasState::Resting || gasState==GasState::Standby || gasState==GasState::Recovering)startCycle(now);
  }else if((strcmp(c.action,"off")==0 || strcmp(c.action,"restart")==0) && localOffAllowed() && gasDataValid){
    const bool restart=strcmp(c.action,"restart")==0;
    if((restart&&c.seconds!=10)||(!restart&&(c.seconds<10||c.seconds>60))){reportRemote(c.id,"rejected");return;}
    manualMode=restart?3:2;manualAt=now;manualMs=c.seconds*1000UL;
    clearSamples();setGasPower(false,now);enterGasState(GasState::Recovering,now);
  }else{reportRemote(c.id,"rejected");return;}
  forceSend=true;reportRemote(c.id,"applied");
}
void updateGasController(uint32_t now) {
  if(!ADI_AUTO_SAMPLE) return;
  updateCombustion(now);
  if(numericalAlarm()){alarmHold=true;alarmClearing=false;}
  else if(alarmHold){
    if(!gasDataValid) alarmClearing=false;
    else if(!alarmClearing){alarmClearing=true;clearAt=now;}
    else if(elapsed(now,clearAt,ALARM_CLEAR_MS)){alarmHold=false;alarmClearing=false;}
  }
  applyRemote(now);
  if(manualMode && (elapsed(now,manualAt,manualMs) || (manualMode>=2&&!localOffAllowed()))){manualMode=0;startCycle(now);reportRemote(nullptr,"ended");}
  if(manualMode>=2){reportRemote(nullptr,nullptr);return;}
  if(!combustionKnown){
    if(gasState!=GasState::Fault)failCycle(now);
    return;
  }
  // On known cooldown, finish monitoring until both probes stay below 70C
  // for 10 minutes and any numerical alert has cleared.
  if(!manualMode && !ADI_AUTO_SAMPLE_ALWAYS && !combustionActive && !alarmHold){
    if(gasState!=GasState::Standby){setGasPower(false,now);enterGasState(GasState::Standby,now);}
    return;
  }
  switch(gasState){
    case GasState::Standby:startCycle(now);break;
    case GasState::Resting:if(elapsed(now,cycleAt,CYCLE_MS))startCycle(now);break;
    case GasState::Recovering:
      if(elapsed(now,stateAt,RECOVERY_OFF_MS)){setGasPower(true,now);enterGasState(GasState::Warming,now);}
      break;
    case GasState::Warming:
      if(gasDataValid && elapsed(now,powerAt,WARM_MIN_MS)){
        clearSamples();enterGasState(GasState::Sampling,now);accumulateGas();
      }else if(elapsed(now,powerAt,WARM_TIMEOUT_MS)||elapsed(now,cycleAt,CYCLE_MS-SAMPLE_MS))retryGas(now);
      break;
    case GasState::Sampling:
      if(!gasDataValid){
        if(++invalidRun>=3 || elapsed(now,stateAt,SAMPLE_MS)){retryGas(now);break;}
        break;
      }
      invalidRun=0;
      if(elapsed(now,stateAt,SAMPLE_MS)){
        if(!completeSample()){failCycle(now);break;}
        if(manualMode==1 || (alarmHold&&!JRAIOT_RESEARCH_FIXED_CYCLE)){clearSamples();stateAt=now;accumulateGas();} // Timed manual ON or retained alarm protection.
        else {setGasPower(false,now);enterGasState(GasState::Resting,now);}
      }else accumulateGas();
      break;
    case GasState::Fault:
      // Keep power on, report fault; if stable data returns after minimum warm-up,
      // resume without another power interruption. Retain fault when retry budget exhausted
      // until valid frames return; a new cycle starts only after recovery.
      if(gasDataValid && elapsed(now,powerAt,WARM_MIN_MS)){
        cycleAt=now;retries=0;clearSamples();enterGasState(GasState::Sampling,now);accumulateGas();
      }
      break;
  }
}


uint16_t crc16(const uint8_t* b, size_t n) {
  uint16_t crc=0xFFFF;
  for(size_t i=0;i<n;i++) {
    crc^=b[i];
    for(uint8_t bit=0;bit<8;bit++) crc=(crc&1)?(crc>>1)^0xA001:(crc>>1);
  }
  return crc;
}
uint16_t be16(const uint8_t* b) {
  return (uint16_t(b[0])<<8)|b[1];
}
int32_t signed16(uint16_t u) {
  return (u&0x8000)?int32_t(u)-65536:int32_t(u);
}

// Read-only Modbus. Consumes only one response frame, checks CRC, address,
// function, payload size and handles exception frames as failures.
bool readModbus(uint8_t addr,uint8_t fc,uint16_t startReg,uint16_t qty,
                uint8_t* rx,size_t capacity,size_t &rxLen) {
  const size_t expected=5+2*size_t(qty);
  rxLen=0;
  if(expected>capacity || qty==0 || qty>60) return false;

  uint8_t tx[8]={addr,fc,uint8_t(startReg>>8),uint8_t(startReg),
                 uint8_t(qty>>8),uint8_t(qty),0,0};
  uint16_t crc=crc16(tx,6);
  tx[6]=uint8_t(crc); tx[7]=uint8_t(crc>>8);

  while(bus.available()) bus.read();
  digitalWrite(RS485_EN,HIGH);
  delayMicroseconds(300);
  bus.write(tx,8);
  bus.flush();
  delayMicroseconds(500);
  digitalWrite(RS485_EN,LOW);

  uint32_t started=millis(), lastByte=started;
  size_t frameTarget=0;
  while((uint32_t)(millis()-started)<MODBUS_TIMEOUT_MS) {
    while(bus.available()) {
      if(rxLen>=capacity) return false;
      rx[rxLen++]=uint8_t(bus.read());
      lastByte=millis();
      if(rxLen==3) {
        if(rx[1]==uint8_t(fc|0x80)) frameTarget=5;
        else if(rx[1]==fc) frameTarget=5+rx[2];
      }
    }
    if(frameTarget && rxLen>=frameTarget) break;
    if(rxLen && (uint32_t)(millis()-lastByte)>45) break;
    delay(1);
  }

  if(rxLen<5) return false;
  crc=crc16(rx,rxLen-2);
  if(rx[rxLen-2]!=uint8_t(crc) || rx[rxLen-1]!=uint8_t(crc>>8)) return false;
  if(rx[0]!=addr || rx[1]==uint8_t(fc|0x80)) return false;
  return rx[1]==fc && rxLen==expected && rx[2]==qty*2;
}

void readCWT() {
  uint8_t rx[16]={};size_t n=0;
  bool ok=readModbus(CWT_ID,0x03,0x0000,2,rx,sizeof(rx),n);
  if(ok) {
    float h=be16(rx+3)/10.0f;
    float t=signed16(be16(rx+5))/10.0f;
    ok=(h>=0 && h<=100 && t>=-30 && t<=80);
    if(ok) {humidity=h; ambientC=t;}
  }
  cwt.online=ok;
  if(ok) {cwt.ok++;cwt.lastOK=millis();}
  else {cwt.err++;humidity=NAN;ambientC=NAN;}
}

void readEbyte() {
  uint8_t rx[32]={};size_t n=0;
  bool ok=readModbus(EBYTE_ID,0x04,0x0190,6,rx,sizeof(rx),n);
  ebyte.online=ok;
  ch4Valid=false;ch5Valid=false;ch4C=NAN;ch5C=NAN;
  if(ok) {
    for(uint8_t ch=3;ch<=4;ch++) {
      uint16_t raw=be16(rx+3+ch*2);
      float value=signed16(raw)/10.0f;
      bool valid=(raw!=0xFC19 && value>=-200 && value<=1350);
      if(ch==3) {ch4Valid=valid;if(valid) ch4C=value;}
      if(ch==4) {ch5Valid=valid;if(valid) ch5C=value;}
    }
    ebyte.ok++;ebyte.lastOK=millis();
  } else ebyte.err++;
}

void readZEH() {
  uint8_t rx[24]={};size_t n=0;
  bool ok=readModbus(ZEH_ID,0x03,0x0001,4,rx,sizeof(rx),n);
  zeh.online=ok;
  gasDataValid=false;
  gasWarmupLike=false;
  if(ok) {
    zeh.ok++; zeh.lastOK=millis();
    memcpy(lastRaw,rx+3,8);rawFrameSeen=true;
    // A CRC-valid frame can still contain an all-zero placeholder during startup.
    bool allZero=true;
    for(uint8_t i=3;i<=10;i++) if(rx[i]!=0) allZero=false;
    if(allZero) {
      gasWarmupLike=true;rawZeroFrames++;
      gasReadyFrames=0;
    } else {
      // Do not use a fixed warm-up timer: we have no documented READY flag.
      // Two consecutive non-placeholder frames provide basic stability gating.
      if(gasReadyFrames<2) gasReadyFrames++;
      gasDataValid=(gasReadyFrames>=2);
      coPPM=be16(rx+3);
      h2PPM=be16(rx+5);
      vocPPM=be16(rx+7);
      gasModuleC=int(rx[9])-40;
      gasFlags=rx[10];
      if(gasDataValid && !readySeen){readySeen=true;readyElapsed=millis()-powerAt;}
    }
  } else {
    zeh.err++;
    gasReadyFrames=0;
  }
  // Availability is tracked separately from the numeric values.
  // UI/JSON only exposes measurements when gasDataValid=true.
}

void updateHeartbeatMode() {
  // Startup, incomplete bus, sensor alarms, or disconnected thermocouple -> faster blink.
  // All 3 devices online, probes valid, no flags -> slow heartbeat.
  const bool intentionalOff=ADI_AUTO_SAMPLE && (gasState==GasState::Standby || gasState==GasState::Resting);
  const bool healthy=cwt.online && ebyte.online && ch4Valid && ch5Valid && (intentionalOff || (zeh.online && gasDataValid));
  heartbeatMode = healthy ? 1 : 2;
}
String asJSONFloat(float f,int dp=1) {
  return isnan(f) ? "null" : String(f,dp);
}
String asJSONBool(bool b) {return b?"true":"false";}

String isoUTC(time_t t) {
  if(t<1700000000) return "null";
  struct tm utc; if(!gmtime_r(&t,&utc)) return "null";
  char buf[25]; if(!strftime(buf,sizeof(buf),"%Y-%m-%dT%H:%M:%SZ",&utc))return "null";
  return "\""+String(buf)+"\"";
}
bool liveGas() {return gasDataValid && (!ADI_AUTO_SAMPLE || gasState==GasState::Sampling);}
String gasSamplingJSON() {
  String s="{\"mode\":\"auto\",\"state\":\""+String(stateName())+"\"";
  s+=",\"powerOn\":"+asJSONBool(gasPowerOn);
  s+=",\"combustionActive\":"+(combustionKnown?asJSONBool(combustionActive):String("null"));
  s+=",\"cycleIntervalSec\":600,\"samplingDurationSec\":60";
  s+=",\"warmupElapsedSec\":"+String((unsigned long)(readySeen?min<uint32_t>(readyElapsed/1000,600):gasPowerOn?min<uint32_t>((millis()-powerAt)/1000,600):0));
  s+=",\"retryCount\":"+String(retries);
  s+=",\"lastSample\":";
  if(lastSample.valid){
    s+="{\"co\":"+String(lastSample.co,2)+",\"h2\":"+String(lastSample.h2,2)+",\"voc\":"+String(lastSample.voc,2);
    if(isfinite(lastSample.moduleTempMean))s+=",\"gasModuleC\":"+String(lastSample.moduleTempMean,2);
    s+=",\"sampleCount\":"+String(lastSample.count)+",\"measuredAt\":"+isoUTC(lastSample.measuredAt)+"}";
  }else s+="null";
  s+=",\"nextSampleAt\":";
  const uint32_t age=millis()-cycleAt;
  s+=(gasState==GasState::Resting && age<CYCLE_MS)?isoUTC(time(nullptr)+(CYCLE_MS-age+999)/1000):String("null");
  return s+"}";
}
void handleStatus() {
  String s;
  s.reserve(1150);
  s="{\"firmware\":\"1.1.1\",\"uptime_s\":"+String(millis()/1000UL);
  s+=",\"boot_reason\":"+String(int(bootReason));
  s+=",\"free_heap\":"+String(ESP.getFreeHeap());
  s+=",\"polls\":"+String(polls);
  s+=",\"wifi_sta_connected\":"+asJSONBool(WiFi.status()==WL_CONNECTED);
  uint32_t okCount, errCount; int httpCode;
  portENTER_CRITICAL(&txMux);
  okCount=txOK; errCount=txError; httpCode=lastHttpStatus;
  portEXIT_CRITICAL(&txMux);
  s+=",\"http_ok\":"+String(okCount);
  s+=",\"http_errors\":"+String(errCount);
  s+=",\"last_http_status\":"+String(httpCode);
  s+=",\"telemetry_queue_ready\":"+asJSONBool(telemetryQueue!=nullptr);
  const bool busOnline=cwt.online || ebyte.online || zeh.online;
  const bool ready=cwt.online && ebyte.online && ch4Valid && ch5Valid && zeh.online && gasDataValid;
  const bool fault=!cwt.online || !ebyte.online || !zeh.online ||
                   !ch4Valid || !ch5Valid;
  s+=",\"bus_online\":"+asJSONBool(busOnline);
  s+=",\"sensor_ready\":"+asJSONBool(ready);
  s+=",\"sensor_fault\":"+asJSONBool(fault);
  s+=",\"warming_up\":"+asJSONBool(zeh.online && !gasDataValid);
  s+=",\"led_mode\":\""+String(heartbeatMode==1?"NORMAL":heartbeatMode==2?"DEGRADED":"BOOT")+"\"";
  s+=",\"cwt\":{\"id\":3,\"online\":"+asJSONBool(cwt.online);
  s+=",\"temperature_c\":"+asJSONFloat(ambientC);
  s+=",\"humidity_rh\":"+asJSONFloat(humidity);
  s+=",\"ok\":"+String(cwt.ok)+",\"errors\":"+String(cwt.err)+"}";
  s+=",\"ebyte\":{\"id\":2,\"online\":"+asJSONBool(ebyte.online);
  s+=",\"ch4_c\":"+asJSONFloat(ch4C)+",\"ch5_c\":"+asJSONFloat(ch5C);
  s+=",\"ch4_connected\":"+asJSONBool(ch4Valid);
  s+=",\"ch5_connected\":"+asJSONBool(ch5Valid);
  s+=",\"ok\":"+String(ebyte.ok)+",\"errors\":"+String(ebyte.err)+"}";
  s+=",\"zeh100\":{\"id\":1,\"online\":"+asJSONBool(zeh.online);
  s+=",\"data_valid\":"+asJSONBool(gasDataValid);
  s+=",\"warmup_like\":"+asJSONBool(gasWarmupLike);
  s+=",\"co_ppm\":"+(gasDataValid?String(coPPM):"null");
  s+=",\"h2_ppm\":"+(gasDataValid?String(h2PPM):"null");
  s+=",\"voc_ppm\":"+(gasDataValid?String(vocPPM):"null");
  s+=",\"module_c\":"+(gasDataValid?asJSONFloat(gasModuleC,0):"null");
  s+=",\"flags\":"+(gasDataValid?String(gasFlags):"null");
  s+=",\"ok\":"+String(zeh.ok)+",\"errors\":"+String(zeh.err)+"}";
  s+=",\"io\":{\"do2Coil\":"+(reportedDO2<0?String("null"):asJSONBool(reportedDO2!=0));
  s+=",\"di1Raw\":"+(reportedDI1<0?String("null"):String(reportedDI1));
  s+=",\"ai1Raw\":"+(reportedAI1<0?String("null"):String(reportedAI1));
  s+=",\"ai1MilliVolts\":"+(reportedAI1mV<0?String("null"):String(reportedAI1mV))+"}";
  s+=",\"relay_bench_test\":"+asJSONBool(ADI_RELAY_BENCH_TEST);
  s+=",\"sampling_policy\":\""+String(ADI_RELAY_BENCH_TEST?"relay_test":!ADI_AUTO_SAMPLE?"continuous":ADI_AUTO_SAMPLE_ALWAYS?"all_day":"combustion_only")+"\"";
  s+=",\"power_command_on\":"+asJSONBool(gasPowerOn);
  s+=",\"alarm_hold\":"+asJSONBool(alarmHold);
  s+=",\"ready_elapsed_ms\":"+String(readyElapsed)+",\"recovery_total\":"+String(recoveryTotal)+",\"failed_cycles\":"+String(failedCycles)+",\"zero_frames\":"+String(rawZeroFrames);
  s+=",\"raw_register_bytes\":"; if(rawFrameSeen){s+="[";for(int i=0;i<8;i++){if(i)s+=",";s+=String(lastRaw[i]);}s+="]";}else s+="null";
  if(ADI_AUTO_SAMPLE)s+=",\"gasSampling\":"+gasSamplingJSON();
  s+="}";
  server.sendHeader("Cache-Control","no-store");
  server.send(200,"application/json",s);
}

void handleHome() {
  const char page[] PROGMEM=R"HTML(
<!doctype html><html lang="id"><head><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ADI | JRAIoT Field Monitor</title>
<style>
:root{color-scheme:dark}body{font-family:system-ui,Arial;background:#0e1725;color:#e9f1ff;margin:0;padding:20px}
main{max-width:1000px;margin:auto}header{display:flex;justify-content:space-between;gap:12px;align-items:center}
h1{font-size:23px;margin-bottom:3px}p{color:#9fb0c9;margin-top:0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(245px,1fr));gap:12px}
article{border:1px solid #32445a;border-radius:14px;background:#182639;padding:17px}
small{color:#9fb0c9}strong{font-size:18px}.metric{font-size:20px;margin-top:8px}.good{color:#71e0ae}.bad{color:#ff9a95}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;color:#a9bbd4}
</style></head>
<body><main><header><div><h1>Ahmad Dahlan Smart Incinerator</h1><p>JRAIoT v1.1.1 · Adaptive Gas Sampling · Engineering candidate</p></div><div id="net">Menghubungkan...</div></header>
<p><a style="color:#71e0ae" href="/wifi">Pengaturan Wi-Fi Internet</a> · hanya melalui AP JRAIoT</p>
<section class="grid">
<article><small>PHYSICAL I/O</small><div class="metric">DO1 / DO2 / DI1 / AI1</div><pre id="iodetails"></pre></article>
<article><small>SYSTEM</small><div class="metric" id="system">—</div><pre id="sysdetails"></pre></article>
<article><small>CWT TH01S · ID 3</small><div class="metric" id="cwt">—</div><pre id="cwtdetails"></pre></article>
<article><small>EBYTE ME31 · ID 2</small><div class="metric" id="ebyte">—</div><pre id="ebytedetails"></pre></article>
<article><small>WINSEN ZEH100 · ID 1</small><div class="metric" id="zeh">—</div><pre id="zehdetails"></pre></article>
</section><p style="margin-top:16px">Refresh tiap 2 detik. Status Modbus ONLINE tidak berarti termokopel terhubung. Nilai gas OFFLINE atau frame warm-up ditampilkan sebagai N/A, bukan 0 ppm.</p></main>
<script>
function el(id){return document.getElementById(id)}
function f(x,unit=''){return x===null||x===undefined?'N/A':x+unit}
function status(x){return x?'ONLINE':'OFFLINE'}
async function load(){try{
const r=await fetch('/status',{cache:'no-store'});if(!r.ok)throw Error(r.status);
const d=await r.json();el('net').textContent=d.wifi_sta_connected?'STA Online':'STA Offline / Diagnostik AP';
el('system').textContent=d.uptime_s+' detik';
el('iodetails').textContent=`DO1 load command: ${d.power_command_on?'ON':'OFF'}\
DO2 coil command: ${f(d.io?.do2Coil)}\
DI1 MCU logic: ${f(d.io?.di1Raw)}\
AI1 ADC raw: ${f(d.io?.ai1Raw)}\
AI1 ADC pin: ${f(d.io?.ai1MilliVolts,' mV')}\
Terminal calibration pending`;
el('sysdetails').textContent=`Uptime ${d.uptime_s}s\nPolling ${d.polls}\nBoot reason ${d.boot_reason}\nFree heap ${d.free_heap} B\nWORK/WDI ${d.led_mode}`;
el('cwt').textContent=status(d.cwt.online);
el('cwtdetails').textContent=`Suhu lingkungan: ${f(d.cwt.temperature_c,' °C')}\nKelembapan: ${f(d.cwt.humidity_rh,' %RH')}\nOK: ${d.cwt.ok} | Error: ${d.cwt.errors}`;
el('ebyte').textContent=status(d.ebyte.online);
el('ebytedetails').textContent=`CH4: ${f(d.ebyte.ch4_c,' °C')} (${d.ebyte.ch4_connected?'CONNECTED':'DISCONNECTED'})\nCH5: ${f(d.ebyte.ch5_c,' °C')} (${d.ebyte.ch5_connected?'CONNECTED':'DISCONNECTED'})\nOK: ${d.ebyte.ok} | Error: ${d.ebyte.errors}`;
el('zeh').textContent=d.gasSampling?d.gasSampling.state:!d.zeh100.online?'OFFLINE':(d.zeh100.data_valid?'DATA READY':(d.zeh100.warmup_like?'WARM-UP / ZERO FRAME':'WAITING FOR DATA'));
let alarm=d.zeh100.flags===null?'N/A':String(d.zeh100.flags);
el('zehdetails').textContent=`CO: ${f(d.zeh100.co_ppm,' ppm')}\nH₂: ${f(d.zeh100.h2_ppm,' ppm')}\nVOC: ${f(d.zeh100.voc_ppm,' ppm')}\nSuhu modul: ${f(d.zeh100.module_c,' °C')}\nRaw flag: ${alarm}\nOK: ${d.zeh100.ok} | Error: ${d.zeh100.errors}\nPower command: ${d.power_command_on?'ON':'OFF'}\nRecovery: ${d.recovery_total}\nReady ms: ${d.ready_elapsed_ms}\nRaw: ${JSON.stringify(d.raw_register_bytes)}\nAuto: ${JSON.stringify(d.gasSampling??null)}`;
}catch(e){el('net').textContent='Disconnected / reboot / Wi-Fi lost'}}
load();setInterval(load,2000);
</script></body></html>
)HTML";
  server.send(200,"text/html; charset=utf-8",FPSTR(page));
}


// Wi-Fi configuration: AP-only, password re-confirmation, CSRF token,
// nonblocking trial and single-blob NVS commit only after a successful HTTPS ingest.
// Never expose saved station password in the local UI, status or telemetry.
struct StationConfig { uint32_t magic; char ssid[33]; char password[64]; };
constexpr uint32_t STATION_MAGIC=0x4a524157;
StationConfig activeStation={},candidateStation={};
bool trialQueued=false,trialActive=false,trialConnecting=false;
uint32_t trialAt=0,trialQueuedAt=0,trialGeneration=0,lastWifiSubmit=0;
bool wifiSubmitSeen=false;
char wifiNonce[33]={};
const char* wifiMessage="Menggunakan konfigurasi awal";
bool validStation(const StationConfig& c) {
  if(c.magic!=STATION_MAGIC || !memchr(c.ssid,0,sizeof(c.ssid)) || !memchr(c.password,0,sizeof(c.password)))return false;
  size_t n=strlen(c.ssid),p=strlen(c.password);
  return n>=1 && n<=32 && p>=8 && p<=63 && strcmp(c.ssid,"YOUR_2_4GHZ_WIFI")!=0 && strcmp(c.password,"YOUR_WIFI_PASSWORD")!=0;
}
void loadStation() {
  activeStation.magic=STATION_MAGIC;
  if(strlen(WIFI_SSID)<=32 && strlen(WIFI_PASSWORD)<=63){
    snprintf(activeStation.ssid,sizeof(activeStation.ssid),"%s",WIFI_SSID);
    snprintf(activeStation.password,sizeof(activeStation.password),"%s",WIFI_PASSWORD);
  }
  Preferences p;
  if(p.begin("jraiot-wifi",true)){
    StationConfig saved={};
    if(p.getBytesLength("station")==sizeof(saved) && p.getBytes("station",&saved,sizeof(saved))==sizeof(saved) && validStation(saved)){
      activeStation=saved;wifiMessage="Menggunakan konfigurasi tersimpan";
    }
    memset(&saved,0,sizeof(saved));p.end();
  }
  snprintf(wifiNonce,sizeof(wifiNonce),"%08lx%08lx%08lx%08lx",(unsigned long)esp_random(),(unsigned long)esp_random(),(unsigned long)esp_random(),(unsigned long)esp_random());
}
bool saveStation(const StationConfig& c) {
  Preferences p;
  if(!p.begin("jraiot-wifi",false))return false;
  bool ok=p.putBytes("station",&c,sizeof(c))==sizeof(c);
  p.end();return ok;
}
bool stationConfigured() {return validStation(activeStation);}
bool diagnosticsConfigured() {
  return strlen(AP_PASSWORD)>=12 && strlen(AP_PASSWORD)<=63 &&
    strcmp(AP_PASSWORD,"CHANGE_TO_STRONG_AP_PASSWORD")!=0;
}
bool localWifiRequest() {
  return diagnosticsConfigured() && server.client().localIP()==WiFi.softAPIP();
}
String htmlText(const String& text) {
  String out;
  for(size_t i=0;i<text.length();i++){
    char c=text[i];
    if(c=='&')out+="&amp;";else if(c=='<')out+="&lt;";else if(c=='>')out+="&gt;";else if(c=='"')out+="&quot;";else if(c==39)out+="&#39;";else out+=c;
  }
  return out;
}
void wifiHeaders() {
  server.sendHeader("Cache-Control","no-store");
  server.sendHeader("X-Content-Type-Options","nosniff");
  server.sendHeader("X-Frame-Options","DENY");
  server.sendHeader("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
}
void handleWifi() {
  wifiHeaders();
  if(!localWifiRequest()){server.send(403,"text/plain","AP JRAIoT only");return;}
  String page=F("<!doctype html><html lang='id'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>JRAIoT Wi-Fi</title><style>body{font:16px system-ui;background:#0e1725;color:#e9f1ff;margin:20px}main{max-width:480px;margin:auto}article{background:#182639;border:1px solid #32445a;border-radius:14px;padding:18px}label{display:block;margin:12px 0}input{display:block;box-sizing:border-box;width:100%;padding:10px;margin-top:5px;border:1px solid #64748b;border-radius:6px;background:#0e1725;color:#fff}button{padding:12px;background:#71e0ae;border:0;border-radius:6px;color:#10283c;font-weight:bold}a{color:#71e0ae}small{color:#a9bbd4}</style><main><h1>JRAIoT · Wi-Fi Internet</h1><article><p>Status STA: ");
  page+=WiFi.status()==WL_CONNECTED?"Terhubung":"Tidak terhubung";
  page+=F("</p><p>SSID tersimpan: <strong>");page+=htmlText(String(activeStation.ssid));page+=F("</strong></p><p>");page+=wifiMessage;page+=F("</p>");
  if(trialQueued||trialActive){
    page+=F("<p>Uji jaringan sedang berlangsung (maks. 90 detik). Jika AP terputus karena perubahan kanal, sambungkan ulang dan buka halaman ini.</p><a href='/wifi'>Refresh status</a>");
  }else{
    page+=F("<form action='/wifi' method='POST' autocomplete='off'><input type='hidden' name='nonce' value='");page+=wifiNonce;
    page+=F("'><label>SSID Wi-Fi 2.4 GHz<input name='ssid' maxlength='32' required></label><label>Password Wi-Fi baru<input name='password' type='password' minlength='8' maxlength='63' required autocomplete='new-password'></label><label>Konfirmasi password AP JRAIoT<input name='ap' type='password' required maxlength='63' autocomplete='off'></label><button type='submit'>Uji &amp; simpan jaringan</button></form><p><small>Password lama tidak ditampilkan. Jaringan baru hanya disimpan setelah koneksi dan pengiriman telemetry HTTPS berhasil.</small></p>");
  }
  page+=F("</article><p><a href='/'>Kembali ke diagnostik</a></p></main></html>");
  server.send(200,"text/html; charset=utf-8",page);
}
void handleWifiPost() {
  wifiHeaders();
  if(!localWifiRequest() || !server.hasArg("nonce") || server.arg("nonce")!=wifiNonce || !server.hasArg("ap") || server.arg("ap")!=AP_PASSWORD){server.send(403,"text/plain","Akses ditolak");return;}
  const uint32_t now=millis();
  if(trialQueued||trialActive || (wifiSubmitSeen && !elapsed(now,lastWifiSubmit,10000))){server.send(409,"text/plain","Uji sedang berlangsung atau tunggu sebelum mencoba lagi");return;}
  lastWifiSubmit=now;wifiSubmitSeen=true;
  String ssid=server.arg("ssid"),password=server.arg("password");
  if(ssid.length()<1||ssid.length()>32||password.length()<8||password.length()>63||
     strlen(ssid.c_str())!=ssid.length()||strlen(password.c_str())!=password.length()){server.send(400,"text/plain","SSID/password tidak valid");return;}
  StationConfig next={};next.magic=STATION_MAGIC;
  ssid.toCharArray(next.ssid,sizeof(next.ssid));password.toCharArray(next.password,sizeof(next.password));
  if(!validStation(next)){memset(&next,0,sizeof(next));server.send(400,"text/plain","Konfigurasi tidak valid");return;}
  // A successful field ingest is the proof; never accept a plaintext LAN endpoint for this trial.
  if(!String(TELEMETRY_URL).startsWith("https://")||ADI_RELAY_BENCH_TEST){memset(&next,0,sizeof(next));server.send(409,"text/plain","Uji memerlukan telemetry HTTPS aktif");return;}
  candidateStation=next;memset(&next,0,sizeof(next));
  trialQueued=true;trialQueuedAt=now;wifiMessage="Menunggu uji jaringan baru";
  // Respond before changing the shared AP/STA radio channel.
  server.sendHeader("Location","/wifi",true);server.send(303,"text/plain","");
}
void connectStation() {
  if(!stationConfigured()||WiFi.status()==WL_CONNECTED)return;
  lastWiFiAttemptAt=millis();WiFi.begin(activeStation.ssid,activeStation.password);
}
void finishWifiTrial(bool verified) {
  bool saved=verified&&saveStation(candidateStation);
  portENTER_CRITICAL(&txMux);wifiTrialExpected[0]=0;wifiVerifiedGeneration=0;portEXIT_CRITICAL(&txMux);
  trialActive=false;trialConnecting=false;
  if(saved){activeStation=candidateStation;wifiMessage="Berhasil: telemetry diterima dan konfigurasi baru disimpan";}
  else{
    wifiMessage=verified?"Gagal menyimpan konfigurasi; kembali ke jaringan sebelumnya":"Uji gagal atau timeout; kembali ke jaringan sebelumnya";
    WiFi.disconnect(false);lastWiFiAttemptAt=millis()-WIFI_RETRY_MS;
    if(stationConfigured())WiFi.begin(activeStation.ssid,activeStation.password);
  }
  memset(&candidateStation,0,sizeof(candidateStation));
  WiFi.setAutoReconnect(true);
}
void maintainStation() {
  const uint32_t now=millis();
  if(trialQueued && elapsed(now,trialQueuedAt,750)){
    trialQueued=false;trialActive=true;trialConnecting=false;trialAt=now;
    WiFi.setAutoReconnect(false);WiFi.disconnect(false);
    wifiMessage="Memutus jaringan lama sebelum uji";
  }
  // Do not mark a trial generation until the old STA association is gone,
  // including when testing a new password for the same SSID.
  if(trialActive && !trialConnecting && elapsed(now,trialAt,500) && WiFi.status()!=WL_CONNECTED){
    trialConnecting=true;
    portENTER_CRITICAL(&txMux);
    if(++wifiTrialGeneration==0)++wifiTrialGeneration;
    trialGeneration=wifiTrialGeneration;wifiVerifiedGeneration=0;
    memcpy(wifiTrialExpected,candidateStation.ssid,sizeof(wifiTrialExpected));
    portEXIT_CRITICAL(&txMux);
    WiFi.begin(candidateStation.ssid,candidateStation.password);
    wifiMessage="Menguji koneksi dan pengiriman telemetry";
  }
  if(trialActive){
    uint32_t proof;portENTER_CRITICAL(&txMux);proof=wifiVerifiedGeneration;portEXIT_CRITICAL(&txMux);
    if(trialConnecting && proof==trialGeneration && WiFi.status()==WL_CONNECTED && WiFi.SSID()==candidateStation.ssid){finishWifiTrial(true);return;}
    if(elapsed(now,trialAt,90000)){finishWifiTrial(false);return;}
    return;
  }
  if(trialQueued||!stationConfigured()||WiFi.status()==WL_CONNECTED)return;
  if(elapsed(now,lastWiFiAttemptAt,WIFI_RETRY_MS)){WiFi.disconnect(false);connectStation();}
}
// Only HTTPS (validated TLS chain) or explicit private IP LAN endpoints.
// Credentials must never traverse plaintext public networks.
bool allowedEndpoint(const String& endpoint,bool& tls) {
  tls=endpoint.startsWith("https://");
  if(tls) {
    return endpoint.length()>9 && endpoint.indexOf('@')<0 &&
      endpoint.indexOf('#')<0;
  }
  if(!endpoint.startsWith("http://") || endpoint.indexOf('@')>=0) return false;
  String host=endpoint.substring(7);
  int end=host.indexOf('/');
  if(end>=0) host=host.substring(0,end);
  int colon=host.indexOf(':');
  if(colon>=0) host=host.substring(0,colon);
  IPAddress ip;
  if(!ip.fromString(host)) return false;
  return ip[0]==10 || (ip[0]==172 && ip[1]>=16 && ip[1]<=31) ||
         (ip[0]==192 && ip[1]==168);
}
// Sensor state is snapshotted by loop() only AFTER a complete RS485 poll.
// Background HTTP task never touches the RS485 bus or sensor variables.
String buildTelemetryJSON() {
  String s; s.reserve(850);
  s="{\"deviceId\":\""+String(ADI_DEVICE_ID)+"\"";
  // Confirmed physical wiring: CH4 is chimney, CH5 is furnace.
  s+=",\"stack\":"+asJSONFloat(ch4C);
  s+=",\"furnace\":"+asJSONFloat(ch5C);
  s+=",\"ambient\":"+asJSONFloat(ambientC);
  s+=",\"humidity\":"+asJSONFloat(humidity);
  s+=",\"co\":"+(liveGas()?String(coPPM):"null");
  s+=",\"h2\":"+(liveGas()?String(h2PPM):"null");
  s+=",\"voc\":"+(liveGas()?String(vocPPM):"null");
  s+=",\"smoke\":null";  // An alarm flag is not a numerical smoke reading.
  s+=",\"gasModuleC\":"+(liveGas()&&gasModuleC>=-50&&gasModuleC<=150?asJSONFloat(gasModuleC,0):"null");
  s+=",\"sensors\":{\"cwt\":{\"online\":"+asJSONBool(cwt.online);
  s+=",\"errors\":"+String(cwt.err)+"}";
  s+=",\"ebyte\":{\"online\":"+asJSONBool(ebyte.online);
  s+=",\"ch4Connected\":"+asJSONBool(ch4Valid);
  s+=",\"ch5Connected\":"+asJSONBool(ch5Valid);
  s+=",\"errors\":"+String(ebyte.err)+"}";
  s+=",\"zeh100\":{\"online\":"+asJSONBool(zeh.online);
  s+=",\"dataValid\":"+asJSONBool(liveGas());
  s+=",\"warmupLike\":"+asJSONBool(gasWarmupLike);
  s+=",\"flags\":"+(liveGas()?String(gasFlags):"null");
  s+=",\"errors\":"+String(zeh.err)+"}}";
  if(ADI_AUTO_SAMPLE)s+=",\"gasSampling\":"+gasSamplingJSON();
  s+="}";
  return s;
}
void pushTelemetry(const char* payload) {
  if(WiFi.status()!=WL_CONNECTED) { recordPost(-110); return; }
  if(strlen(TELEMETRY_INGEST_KEY)<24 ||
     strcmp(TELEMETRY_INGEST_KEY,"PASTE_LONG_PRIVATE_INGEST_KEY_HERE")==0) {
    recordPost(-111); return;
  }
  const String url(TELEMETRY_URL);
  bool tls=false;
  if(!allowedEndpoint(url,tls)) {recordPost(-100);return;}
  if(tls) {
    if(!ntpConfigured) {
      configTime(0,0,"pool.ntp.org","time.google.com");
      ntpConfigured=true;
    }
    if(time(nullptr)<1700000000) {recordPost(-101);return;}
  }

  WiFiClient plain;
  WiFiClientSecure secure;
  if(tls) secure.setCACert(ADI_TRUSTED_CA_ROOTS);
  HTTPClient http;
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  uint32_t trialProof=0;
  char expected[33]={};
  portENTER_CRITICAL(&txMux);
  if(wifiTrialExpected[0]){trialProof=wifiTrialGeneration;memcpy(expected,wifiTrialExpected,sizeof(expected));}
  portEXIT_CRITICAL(&txMux);
  if(!tls||!expected[0]||WiFi.status()!=WL_CONNECTED||WiFi.SSID()!=expected)trialProof=0;
  const bool opened=tls ? http.begin(secure,url) : http.begin(plain,url);
  if(!opened) { recordPost(-102); return; }
  http.addHeader("Content-Type","application/json");
  http.addHeader("Authorization",String("Bearer ")+TELEMETRY_INGEST_KEY);
  http.addHeader("Cache-Control","no-store");
  int status=http.POST(String(payload));
  http.end();
  recordPost(status);
  if(status==201 && trialProof && WiFi.status()==WL_CONNECTED && WiFi.SSID()==expected){
    portENTER_CRITICAL(&txMux);
    if(wifiTrialGeneration==trialProof && wifiTrialExpected[0])wifiVerifiedGeneration=trialProof;
    portEXIT_CRITICAL(&txMux);
  }
}
// Previous completed command HTTPS request duration (includes TLS/server, not ICMP).
long previousRemoteHttpMs=-1;
int previousRemoteHttpCode=0;
// TLS command polling runs in the existing network worker, never on RS485 or WDI.
void pollRemote() {
  if(!JRAIOT_REMOTE_ENABLED || !remoteQueue || WiFi.status()!=WL_CONNECTED ||
     strlen(JRAIOT_REMOTE_KEY)<32 || time(nullptr)<1700000000) return;
  const String url(JRAIOT_REMOTE_URL);
  // Fixed deployment origin, no redirects or arbitrary URL input.
  if(url!="https://adi-incinerator.live/api/jraiot/device")return;
  RemoteStatus state={};
  portENTER_CRITICAL(&remoteMux);state=remoteStatus;portEXIT_CRITICAL(&remoteMux);
  WiFiClientSecure secure;secure.setCACert(ADI_TRUSTED_CA_ROOTS);
  HTTPClient http;http.setConnectTimeout(HTTP_TIMEOUT_MS);http.setTimeout(HTTP_TIMEOUT_MS);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  if(!http.begin(secure,url))return;
  http.addHeader("Authorization",String("Bearer ")+JRAIOT_REMOTE_KEY);
  http.addHeader("Content-Type","text/plain");
  String payload=String(ADI_DEVICE_ID)+"|"+remoteBoot+"|"+(state.ack[0]?state.ack:"-")+"|"+state.result+"|"+state.mode+"|"+(state.power?"1":"0")+"|"+(JRAIOT_MAINTENANCE_OFF_ALLOWED?"1":"0");
  payload+="|1.1.1|"+String(millis()/1000UL)+"|"+String(WiFi.RSSI())+"|"+String(previousRemoteHttpMs)+"|"+String(previousRemoteHttpCode)+"|"+String(ESP.getFreeHeap());
  payload+="|"+(state.do2Coil<0?String("-"):String(state.do2Coil));
  payload+="|"+(state.di1Raw<0?String("-"):String(state.di1Raw));
  payload+="|"+(state.ai1Raw<0?String("-"):String(state.ai1Raw));
  payload+="|"+(state.ai1MilliVolts<0?String("-"):String(state.ai1MilliVolts));
  const uint32_t started=millis();
  int status=http.POST(payload);
  if(status==200 && http.getSize()<=160){
    String response=http.getString();RemoteCommand c={};char boot[33]={};char extra=0;
    if(response.length()<=160 && sscanf(response.c_str(),"%32[0-9a-f]|%32[0-9a-f]|%lu|%11[a-z]|%u%c",c.id,boot,&c.expiry,c.action,&c.seconds,&extra)==5 &&
      strlen(c.id)==32 && strcmp(boot,remoteBoot)==0 && c.expiry>(unsigned long)time(nullptr) && c.expiry<=(unsigned long)time(nullptr)+90){
      xQueueOverwrite(remoteQueue,&c);
    }
  }
  http.end();
  previousRemoteHttpMs=long(millis()-started);previousRemoteHttpCode=status;
}
void telemetryWorker(void*) {
  TelemetryPacket packet = {};
  for (;;) {
    if(xQueueReceive(telemetryQueue, &packet, portMAX_DELAY)==pdTRUE){
      pushTelemetry(packet.body);pollRemote();
    }
  }
}
void queueTelemetry() {
  if(telemetryQueue==nullptr) return;
  const String body=buildTelemetryJSON();
  if(body.length()==0 || body.length()>=TELEMETRY_PACKET_CAPACITY) {
    recordPost(-103); return;
  }
  TelemetryPacket packet = {};
  body.toCharArray(packet.body,sizeof(packet.body));
  // One-slot newest-only queue: no stale backlog after Wi-Fi reconnect.
  xQueueOverwrite(telemetryQueue, &packet);
}

void setup() {
  // GPIO3 is UART0 RX/WORK-WDI. NO Serial.begin() here.
  bootReason=esp_reset_reason();
#if CONFIG_IDF_TARGET_ESP32
  pinMode(DI1_PIN,INPUT);pinMode(AI1_PIN,INPUT);analogReadResolution(12);analogSetPinAttenuation(AI1_PIN,ADC_11db);
#endif
  if(ADI_AUTO_SAMPLE || ADI_RELAY_BENCH_TEST){
    pinMode(RELAY_DATA,OUTPUT);pinMode(RELAY_CLK,OUTPUT);pinMode(RELAY_LATCH,OUTPUT);
    digitalWrite(RELAY_CLK,LOW);writeRelay(true);
  }
  powerAt=cycleAt=stateAt=millis();
  pinMode(RS485_EN,OUTPUT);
  digitalWrite(RS485_EN,LOW);
  bus.begin(9600,SERIAL_8N1,RS485_RX,RS485_TX);

  gpio_set_direction(static_cast<gpio_num_t>(WORK_WDI),GPIO_MODE_OUTPUT);
  gpio_set_level(static_cast<gpio_num_t>(WORK_WDI),0);
  hbLevel=false; hbTicks=0; heartbeatMode=0;
  esp_timer_create_args_t args={};
  args.callback=&heartbeatCallback;
  args.arg=nullptr;
  args.dispatch_method=ESP_TIMER_TASK;
  args.name="EG118_WDI";
  if(esp_timer_create(&args,&heartbeatTimer)==ESP_OK)
    esp_timer_start_periodic(heartbeatTimer,100000);

  loadStation();
  WiFi.persistent(false); // Only commit our verified single NVS blob.
  WiFi.mode(diagnosticsConfigured()?WIFI_AP_STA:WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.setSleep(false);
  if(diagnosticsConfigured()) WiFi.softAP(AP_SSID, AP_PASSWORD, 1, 0, 2);
  connectStation();

  server.on("/",HTTP_GET,handleHome);
  server.on("/status",HTTP_GET,handleStatus);
  server.on("/wifi",HTTP_GET,handleWifi);
  server.on("/wifi",HTTP_POST,handleWifiPost);
  if(diagnosticsConfigured()) server.begin();

  if(JRAIOT_REMOTE_ENABLED && ADI_AUTO_SAMPLE && !ADI_RELAY_BENCH_TEST){
    snprintf(remoteBoot,sizeof(remoteBoot),"%08lx%08lx%08lx%08lx",(unsigned long)esp_random(),(unsigned long)esp_random(),(unsigned long)esp_random(),(unsigned long)esp_random());
    remoteQueue=xQueueCreate(1,sizeof(RemoteCommand));
  }
  telemetryQueue=xQueueCreate(1,sizeof(TelemetryPacket));
  if(telemetryQueue!=nullptr) {
    if(xTaskCreate(telemetryWorker,"ADI_TLS",8192,nullptr,1,
                   &telemetryTaskHandle)!=pdPASS) {
      vQueueDelete(telemetryQueue);
      telemetryQueue=nullptr;
      telemetryTaskHandle=nullptr;
    }
  }

  const uint32_t started=millis();
  while((uint32_t)(millis()-started)<BOOT_SETTLE_MS) {
    if(diagnosticsConfigured()) server.handleClient();
    delay(2);
  }
  lastPoll=millis()-POLL_INTERVAL_MS;
  lastSendAt=millis(); // First telemetry after ~10 seconds, not a boot spike.
}
void loop() {
  if(diagnosticsConfigured()) server.handleClient();
  maintainStation();
  if((uint32_t)(millis()-lastPoll)>=POLL_INTERVAL_MS) {
    lastPoll=millis();
    ++polls;
    if(gasPowerOn) readZEH();  // Never count an intentionally powered-off ZEH as a bus error.
    delay(INTER_SENSOR_MS);
    readCWT();  // ID3, FC03 start 0x0000 qty2
    delay(INTER_SENSOR_MS);
    readEbyte(); // ID2, FC04 start 0x0190 qty6, CH4/CH5
    if(ADI_RELAY_BENCH_TEST){
      // Unloaded contact test only: 10s ON/OFF. No telemetry in bench mode.
      if(elapsed(millis(),powerAt,10000) && gasPowerOn){setGasPower(false,millis());stateAt=millis();}
      else if(!gasPowerOn && elapsed(millis(),stateAt,10000))setGasPower(true,millis());
    }
    samplePhysicalInputs();
    updateGasController(millis());
    reportRemote(nullptr,nullptr);
    updateHeartbeatMode();

    if(!ADI_RELAY_BENCH_TEST && (forceSend || (uint32_t)(millis()-lastSendAt)>=SEND_INTERVAL_MS)) {
      forceSend=false;
      lastSendAt=millis();
      queueTelemetry(); // Snapshot only; HTTPS happens in another task.
    }
  }
  delay(1);
}
