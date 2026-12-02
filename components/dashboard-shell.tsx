"use client";

import { useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, BarChart3, Bell, BrainCircuit, Camera, Cloud, Cpu, Download, Flame, Gauge, History, Home, LogOut, MapPin, RefreshCcw, Settings, ShieldCheck, Thermometer, Users, Wifi, Wind } from "lucide-react";
import UserManagement from "@/components/user-management";

import IncineratorVisual from "@/components/incinerator-visual";
import { GasUpdateMeta } from "@/components/gas-update-meta";
import VisionMonitor from "@/components/vision-monitor";
import { TelemetryTrendChart } from "@/components/telemetry-trend-chart";
import { CombinedHistoryChart } from "@/components/combined-history-chart";
import { ArchiveCoverage, type PlotGap } from "@/lib/archive-chart-sampler";
import { buildTrendPlot, buildGasHistoryPlot } from "@/lib/history-plot";
import type { GasSample, GasHistoryPoint, Telemetry, TelemetryResponse, SensorKey } from "@/lib/telemetry";
import { DEFAULT_THRESHOLDS, evaluateLoT, gasReading, gasHealth, gasSamplingLabel, type Thresholds, type RuleEvent } from "@/lib/logic-tree";
import { explainReadings } from "@/lib/lot-insights";

type TabId = "beranda" | "riwayat" | "ai" | "vision" | "alarm" | "perangkat" | "pengaturan" | "pengguna";
type ThresholdDraft = Record<keyof Thresholds, string>;
const navItems: { id: TabId; label: string; icon: typeof Home }[] = [
  { id: "beranda", label: "Beranda", icon: Home },
  { id: "riwayat", label: "Riwayat", icon: History },
  { id: "ai", label: "Analisis", icon: BrainCircuit },
  { id: "vision", label: "Pantauan Asap", icon: Camera },
  { id: "alarm", label: "Peringatan", icon: Bell },
  { id: "perangkat", label: "Perangkat", icon: Cpu },
  { id: "pengaturan", label: "Pengaturan", icon: Settings },
  { id: "pengguna", label: "Manajemen Pengguna", icon: Users }
];
const thresholdKeys: (keyof Thresholds)[] = ["activeTemp", "transitionTemp", "coWarning", "vocWarning", "riskWarning"];
const thresholdLabels: Record<keyof Thresholds, string> = {
  activeTemp: "Batas suhu pembakaran aktif (°C)",
  transitionTemp: "Batas suhu transisi (°C)",
  coWarning: "Ambang internal CO (ppm)",
  vocWarning: "Ambang internal VOC (ppm)",
  riskWarning: "Ambang indeks risiko furan (0–100)"
};

// Explain internal rule codes in everyday Indonesian. Codes and threshold
// calculations remain untouched for telemetry, testing and operator diagnostics.
const ruleLabels: Record<string, string> = {
  CONNECTION_REQUIRED: "Menunggu data dari alat",
  TEMP_MISSING: "Suhu tungku belum terbaca",
  FURNACE_ACTIVE: "Pembakaran berlangsung",
  FURNACE_COOLING: "Tungku sedang mendingin",
  FURNACE_HEATING: "Tungku sedang memanas",
  FURNACE_IDLE: "Pembakaran belum berlangsung",
  CO_HIGH: "Gas CO meningkat tajam",
  CO_WARNING: "Kadar CO perlu diperhatikan",
  CO_BELOW_INTERNAL_THRESHOLD: "CO dalam batas pemantauan",
  CO_MISSING: "Kadar CO belum terbaca",
  VOC_HIGH: "Gas VOC meningkat tajam",
  VOC_WARNING: "Kadar VOC perlu diperhatikan",
  VOC_BELOW_INTERNAL_THRESHOLD: "VOC dalam batas pemantauan",
  VOC_MISSING: "Kadar VOC belum terbaca",
  RAPID_COOLING: "Suhu turun cepat",
  RAPID_HEATING: "Suhu naik cepat",
  TEMP_STABLE_TREND: "Perubahan suhu stabil",
  HUMIDITY_HIGH: "Udara terlalu lembap",
  AMBIENT_HIGH: "Suhu sekitar terlalu tinggi",
  STACK_TEMP_ANOMALY: "Suhu cerobong perlu diperiksa",
  FURAN_T_LOW: "Suhu pembakaran masih rendah",
  FURAN_T_TRANSITION: "Suhu pembakaran dalam peralihan",
  FURAN_T_ACTIVE: "Suhu pembakaran aktif",
  FURAN_CO_HIGH: "CO tinggi memengaruhi perkiraan risiko",
  FURAN_CO_WARN: "CO meningkat memengaruhi perkiraan risiko",
  FURAN_VOC_HIGH: "VOC tinggi memengaruhi perkiraan risiko",
  FURAN_VOC_WARN: "VOC meningkat memengaruhi perkiraan risiko",
  FURAN_TEMP_DROP: "Suhu turun memengaruhi perkiraan risiko",
  FURAN_SMOKE_RISE: "Indikator asap memengaruhi perkiraan risiko",
  FURAN_INDEX_WARNING: "Perkiraan risiko perlu diperiksa",
  FURAN_UNAVAILABLE: "Perkiraan risiko belum tersedia",
  FURAN_PROCESS_IDLE: "Pembakaran tidak aktif; indeks furan tidak dinilai",
  FURAN_COOLING_UNEVALUATED: "Cerobong masih hangat; pantau pendinginan tanpa skor furan",
  FURAN_IDLE_STACK_UNKNOWN: "Tungku belum aktif; suhu cerobong tidak tersedia",
  NO_INTERNAL_ALERT: "Tidak ada peringatan terdeteksi"
};
function readableRule(rule: string) {
  return ruleLabels[rule] ?? "Kondisi tambahan terdeteksi";
}

function formatNumber(value: number | null | undefined, digits = 1) {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" :
    value.toLocaleString("id-ID", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
function historyTick(value: number) {
  const date=new Date(value);
  return date.toLocaleDateString("id-ID",{day:"2-digit",month:"2-digit"})+" "+date.toLocaleTimeString("id-ID",{hour:"2-digit",minute:"2-digit",hour12:false});
}
// Round only presentation, never the samples or the analysis inputs.
function historyGasValue(value: unknown, _name?: unknown, item?: unknown) {
  const entry=item as {dataKey?: string;payload?: {estimatedKeys?: string[]}} | undefined;
  const estimated=!!entry?.dataKey && entry.payload?.estimatedKeys?.includes(entry.dataKey);
  return typeof value === "number" && Number.isFinite(value) ? formatNumber(value, 0)+(estimated?" (perkiraan)":"") : "—";
}
function historyEnvironmentValue(value: unknown, _name?: unknown, item?: unknown) {
  const entry=item as {dataKey?: string;payload?: {estimatedKeys?: string[]}} | undefined;
  const estimated=!!entry?.dataKey && entry.payload?.estimatedKeys?.includes(entry.dataKey);
  return typeof value === "number" && Number.isFinite(value) ? formatNumber(value, 1)+(estimated?" (perkiraan)":"") : "—";
}
function historyTooltipTime(value: unknown) {
  return new Date(Number(value)).toLocaleString("id-ID",{dateStyle:"medium",timeStyle:"medium"});
}
function formatClock(iso: string | undefined) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "medium", timeZone:"Asia/Jakarta" })+" WIB";
}
const TELEMETRY_OFFLINE_AFTER_MS = 60_000; // Six nominal 10-second reporting intervals.
type SensorTone = "furnace" | "stack" | "co" | "voc" | "ambient" | "humidity" | "h2" | "smoke";
function MetricCard({ title, value, unit, icon: Icon, note, gasMeta, tone, offline = false }: {
  title: string; value: string; unit?: string; icon: typeof Home; note?: string; gasMeta?: React.ReactNode; tone: SensorTone; offline?: boolean
}) {
  return (
    <article className={"metric-card sensor-card sensor-tone-" + tone}>
      <div className="metric-card-head"><div className="metric-icon"><Icon size={18} /></div></div>
      <div className="metric-body">
        <span className="metric-label">{title}</span>
        <div className="metric-value">{value}{unit && <small>{unit}</small>}</div>
        {gasMeta ?? <span className="metric-note">{offline ? (value === "—" ? "OFFLINE · Belum ada pembacaan" : "OFFLINE · Data terakhir, bukan live") : note ?? (value === "—" ? "Menunggu pembacaan sensor" : "Pembacaan sensor terakhir")}</span>}
      </div>
    </article>
  );
}
function DevicePill({ name, status, active }: { name: string; status: string; active: boolean }) {
  return (
    <div className="device-pill">
      <span className={active ? "status-dot" : "offline-dot"} />
      <div><strong>{name}</strong><small>{status}</small></div>
    </div>
  );
}
type StatusTone = "safe" | "caution" | "danger" | "critical" | "muted";

// Warna menunjukkan kondisi indikator internal, bukan hasil uji emisi lingkungan.
function riskPresentation(index: number | null, fresh: boolean, paused = false): { label: string; tone: StatusTone } {
  if (!fresh) return { label: "BELUM TERSEDIA", tone: "muted" };
  if (paused) return { label: "TIDAK MEMBAKAR", tone: "muted" };
  if (index === null) return { label: "BELUM TERSEDIA", tone: "muted" };
  if (index < 25) return { label: "NORMAL", tone: "safe" };
  if (index < 50) return { label: "WASPADA", tone: "caution" };
  if (index < 75) return { label: "BAHAYA", tone: "danger" };
  return { label: "KRITIS", tone: "critical" };
}

function monitoringPresentation(severity: "normal" | "warning" | "critical" | "unknown"): { label: string; tone: StatusTone } {
  if (severity === "normal") return { label: "NORMAL", tone: "safe" };
  if (severity === "warning") return { label: "WASPADA", tone: "caution" };
  if (severity === "critical") return { label: "BAHAYA", tone: "critical" };
  return { label: "BELUM TERSEDIA", tone: "muted" };
}

function EventList({ events, live, gasAvailable }: { events: RuleEvent[]; live: boolean; gasAvailable: boolean }) {
  if (!live) return <p className="no-data">Peringatan akan aktif setelah pembacaan terbaru tersedia.</p>;
  if (events.length === 0 && !gasAvailable) return <p className="no-data">Belum ada pengukuran gas terbaru. Kondisi gas saat ini belum dapat dipastikan.</p>;
  if (events.length === 0) return <p className="no-data no-data-normal"><span className="status-label risk-safe">NORMAL</span> Tidak ada peringatan pada parameter yang terbaca. Pantau pembacaan secara berkala.</p>;
  return (
    <div className="event-list">
      {events.map((event) => (
        <div className="event-row" key={event.code}>
          <span className={event.severity === "critical" ? "warning-dot" : "offline-dot"} />
          <div><strong>{event.title}</strong><small>{event.detail}</small></div>
          <span className={"event-level status-label risk-" + (event.severity === "critical" ? "critical" : "caution")}>{event.severity === "critical" ? "BAHAYA" : "WASPADA"}</span>
        </div>
      ))}
    </div>
  );
}

export default function DashboardShell({ mode = "admin", username = "" }: { mode?: "admin" | "operator"; username?: string }) {
  const isAdmin = mode === "admin";
  const [tab, setTab] = useState<TabId>("beranda");
  const [latest, setLatest] = useState<Telemetry | null>(null);
  const [lastGasSample,setLastGasSample]=useState<GasSample|null>(null);
  const [archiveGasSamples,setArchiveGasSamples]=useState<GasHistoryPoint[]>([]);
  const [archiveGaps,setArchiveGaps]=useState<PlotGap[]>([]);
  const [archiveDomain,setArchiveDomain]=useState<[number,number]|null>(null);
  const [history, setHistory] = useState<Telemetry[]>([]);
  const [storageReady, setStorageReady] = useState(true);
  const [apiError, setApiError] = useState("");
  // Nilai awal harus identik antara SSR dan render pertama di browser.
  // Jam aktif diisi dari useEffect setelah hydration agar tidak berbeda pada HP.
  const [now, setNow] = useState(0);
  const [thresholds, setThresholds] = useState<Thresholds>(DEFAULT_THRESHOLDS);
  const [thresholdDraft, setThresholdDraft] = useState<ThresholdDraft>(() => ({
    activeTemp: String(DEFAULT_THRESHOLDS.activeTemp),
    transitionTemp: String(DEFAULT_THRESHOLDS.transitionTemp),
    coWarning: String(DEFAULT_THRESHOLDS.coWarning),
    vocWarning: String(DEFAULT_THRESHOLDS.vocWarning),
    riskWarning: String(DEFAULT_THRESHOLDS.riskWarning)
  }));
  const [settingsMessage, setSettingsMessage] = useState("");
  const [thresholdDraftDirty, setThresholdDraftDirty] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  // Archival history is separate from the 120 live dashboard samples.
  const [archiveMode, setArchiveMode] = useState<"rolling" | "dates">("rolling");
  const [archiveDays, setArchiveDays] = useState(1);
  const [archiveFromDate, setArchiveFromDate] = useState("");
  const [archiveToDate, setArchiveToDate] = useState("");
  const [archiveHistory, setArchiveHistory] = useState<Telemetry[]>([]);
  const [archiveTotal, setArchiveTotal] = useState(0);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const [exportBusy, setExportBusy] = useState(false);
  const [archiveRefresh, setArchiveRefresh] = useState(0);

  const archiveRange = useMemo(() => {
    const params = new URLSearchParams();
    if (archiveMode === "rolling") {
      params.set("days", String(archiveDays));
      return { query: params.toString(), error: "" };
    }
    if (!archiveFromDate || !archiveToDate) return { query: "", error: "Isi tanggal awal dan akhir." };
    const from = new Date(archiveFromDate + "T00:00:00");
    const until = new Date(archiveToDate + "T00:00:00");
    until.setDate(until.getDate() + 1);
    const toMs = until.getTime() - 1;
    const span = toMs - from.getTime();
    if (!Number.isFinite(span) || span < 0 || span > 7 * 86400000) {
      return { query: "", error: "Rentang tanggal minimal 1 hari dan maksimal 7 hari." };
    }
    params.set("from", from.toISOString());
    params.set("to", new Date(toMs).toISOString());
    return { query: params.toString(), error: "" };
  }, [archiveMode, archiveDays, archiveFromDate, archiveToDate]);

  useEffect(() => {
    // Limits belong to the server, never to operator-controlled localStorage.
    // Both roles read the same shared configuration, refreshed every 30 seconds.
    let active = true;
    async function refreshThresholds() {
      try {
        const response = await fetch("/api/thresholds", { cache: "no-store", credentials: "same-origin" });
        if (response.status === 401) { window.location.replace("/login"); return; }
        const result = await response.json() as { thresholds?: Thresholds };
        if (!response.ok || !result.thresholds) throw new Error("Pengaturan pusat belum dapat diakses.");
        if (!active) return;
        const values = result.thresholds;
        setThresholds(values);
        if (isAdmin && !thresholdDraftDirty) {
          setThresholdDraft(Object.fromEntries(thresholdKeys.map(key => [key, String(values[key])])) as ThresholdDraft);
        }
      } catch {
        if (active && isAdmin && tab === "pengaturan") setSettingsMessage("Belum dapat membaca pengaturan dari server.");
      }
    }
    void refreshThresholds();
    const timer = window.setInterval(() => { void refreshThresholds(); }, 30000);
    return () => { active = false; window.clearInterval(timer); };
  }, [isAdmin, tab, thresholdDraftDirty]);

  useEffect(() => {
    // Dashboard uses one light appearance. Clear legacy saved dark mode.
    document.documentElement.classList.remove("dark");
    localStorage.removeItem("adi-telemetry-theme-v2");
  }, []);

  useEffect(() => {
    let active = true;
    let working = false;
    async function refresh() {
      if (working) return;
      working = true;
      try {
        const response = await fetch("/api/telemetry", { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(12000) });
        if (response.status === 401) {
          window.location.replace("/login");
          return;
        }
        if (!response.ok) throw new Error("Server telemetry tidak tersedia.");
        const data = await response.json() as TelemetryResponse;
        if (!active) return;
        setLatest(data.latest ?? null);
        setLastGasSample(data.lastGasSample ?? null);
        setHistory(Array.isArray(data.history) ? data.history : []);
        setStorageReady(data.storageReady);
        setApiError("");
      } catch {
        if (active) {
          setApiError("Koneksi ke server telemetry terputus.");
          // Keep the last successful reading visible, marked OFFLINE rather than live.
        }
      } finally {
        working = false;
        if (active) setNow(Date.now());
      }
    }
    void refresh();
    const timer = window.setInterval(() => { if (active) setNow(Date.now()); void refresh(); }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (tab !== "riwayat" || !archiveRange.query) return;
    let active = true;
    let working = false;
    let timer: number | null = null;
    let nextDelayMs = 10000;
    const controller = new AbortController();
    async function refreshArchive(showLoading = false) {
      if (working) return;
      working = true;
      if (showLoading) setArchiveBusy(true);
      try {
        const response = await fetch("/api/history?" + archiveRange.query, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal
        });
        if (response.status === 401) { window.location.replace("/login"); return; }
        const data = await response.json() as {
          history?: Telemetry[]; gasSamples?: GasHistoryPoint[]; gaps?:PlotGap[]; from?:string; to?:string; total?: number; chartBucketSeconds?: number;
          sampled?: boolean; error?: string
        };
        if (!response.ok) throw new Error(data.error ?? "Riwayat belum dapat dibaca.");
        if (!active) return;
        setArchiveHistory(Array.isArray(data.history) ? data.history : []);
        setArchiveGasSamples(Array.isArray(data.gasSamples)?data.gasSamples:[]);
        setArchiveGaps(Array.isArray(data.gaps)?data.gaps:[]);
        const from=Date.parse(data.from??""),to=Date.parse(data.to??"");
        setArchiveDomain(Number.isFinite(from)&&Number.isFinite(to)&&to>=from?[from,to]:null);
        setArchiveTotal(data.total ?? 0);
        // Large archives are costly to re-read; auto-refresh less frequently.
        nextDelayMs = (data.total ?? 0) > 300 ? 60000 : 10000;
        setArchiveError("");
      } catch (error) {
        if (active && !controller.signal.aborted) {
          setArchiveError(error instanceof Error ? error.message : "Gagal memuat riwayat.");
          // Keep last known graph during a transient outage.
        }
      } finally {
        working = false;
        if (active && showLoading) setArchiveBusy(false);
        // Schedule only after previous request completes. Avoid overlapping scans.
        if (active && archiveMode === "rolling") {
          timer = window.setTimeout(() => { void refreshArchive(); }, nextDelayMs);
        }
      }
    }
    void refreshArchive(true);
    return () => {
      active = false;
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [tab, archiveRange.query, archiveRefresh, archiveMode]);

  async function downloadArchiveCsv() {
    if (!archiveRange.query) return;
    setExportBusy(true);
    setArchiveError("");
    try {
      const response = await fetch("/api/history/export?" + archiveRange.query, {
        credentials: "same-origin", cache: "no-store"
      });
      if (response.status === 401) { window.location.replace("/login"); return; }
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(data?.error ?? "Gagal mengunduh CSV.");
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") ?? "";
      const file = /filename="([a-zA-Z0-9_.-]+)"/.exec(disposition)?.[1] ?? "adi-telemetry.csv";
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = file;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (error) {
      setArchiveError(error instanceof Error ? error.message : "Tidak dapat mengekspor riwayat.");
    } finally { setExportBusy(false); }
  }

  useEffect(() => {
    // Refresh halaman yang dipulihkan dari back/forward cache agar sesi dicek ulang.
    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const ageMs = latest ? now - Date.parse(latest.receivedAt) : Infinity;
  const fresh = !!latest && ageMs >= -5000 && ageMs <= TELEMETRY_OFFLINE_AFTER_MS;
  const offline = !!latest && !fresh;
  const webIssue = Boolean(apiError);
  const previous = history.length >= 2 ? history[history.length - 2] : null;
  const lot = useMemo(() => evaluateLoT(latest, previous, thresholds, fresh), [latest, previous, thresholds, fresh]);
  const operatorReport = useMemo(() => explainReadings(latest, previous, lot, thresholds, fresh),
    [latest, previous, lot, thresholds, fresh]);
  const liveGaps=useMemo(()=>{const coverage=new ArchiveCoverage(thresholds.transitionTemp);history.slice(-120).forEach(p=>coverage.add(p));return coverage.finish(undefined,now||undefined);},[history,thresholds.transitionTemp,now]);
  const chartData = useMemo(() => buildTrendPlot(history.slice(-120),liveGaps), [history,liveGaps]);
  const liveDomain:[number,number]=[chartData[0]?.timeMs??now,Math.max(chartData.at(-1)?.timeMs??now,now)];
  const showChart = history.length >= 2;
  const archiveChartData = useMemo(() => buildTrendPlot(archiveHistory.map((item,index,items)=>({
    ...item,
    furanIndex:evaluateLoT(item,index?items[index-1]:null,thresholds).furanIndex
  })),archiveGaps),[archiveHistory,thresholds,archiveGaps]);
  const gasChartData=useMemo(()=>buildGasHistoryPlot(archiveHistory,archiveGasSamples,archiveGaps),[archiveHistory,archiveGasSamples,archiveGaps]);
  const showArchiveChart = archiveDomain!==null;
  const display = (key: SensorKey, digits = 1) => formatNumber(key === "co" || key === "h2" || key === "voc" ? (latest?.gasSampling || !fresh ? lastGasSample?.[key] : gasReading(latest,key) ?? lastGasSample?.[key]) : latest?.[key], digits);
  const sensorActive = (...keys: SensorKey[]) => fresh && keys.some(key => key === "co" || key === "h2" || key === "voc" ? gasReading(latest, key) !== null : latest?.[key] != null);
  const gasState = gasHealth(latest, fresh);
  const gasStateLabel = gasSamplingLabel(latest,fresh && !webIssue);
  const gasMeta=<GasUpdateMeta sample={lastGasSample} status={gasStateLabel} tone={webIssue?"offline":gasState}/>;
  const virtualSource = latest?.deviceId.startsWith("ESP32-VIRTUAL") ?? false;
  const connectionLabel = !storageReady ? "PENYIMPANAN BELUM SIAP" : offline ? "OFFLINE · DATA TERAKHIR" : webIssue ? "GANGGUAN WEB · DATA TERAKHIR" : fresh ? (virtualSource ? "SIMULASI AKTIF" : "PEMANTAUAN AKTIF") : "MENUNGGU DATA SENSOR";
  // Hanya nilai suhu tungku yang valid dan terbaru menentukan status membakar/tidak.
  // Status ini berbeda dari bahaya emisi yang dihitung terpisah.
  const hasFurnaceReading = fresh && latest?.furnace !== null && latest?.furnace !== undefined;
  const isBurning = hasFurnaceReading && latest?.furnace !== null && latest?.furnace !== undefined && latest.furnace >= thresholds.activeTemp;
  const burnTone = offline || webIssue ? "offline" : !hasFurnaceReading ? "unknown" : isBurning ? "burning" : "idle";
  const burnLabel = offline ? "OFFLINE — DATA TIDAK TERBARU" : webIssue ? "GANGGUAN KONEKSI WEB" : !hasFurnaceReading ? "MENUNGGU DATA SUHU" : isBurning ? "SEDANG MEMBAKAR" : "TIDAK MEMBAKAR";
  const burnDescription = offline || webIssue
    ? apiError
      ? "Koneksi ke server pemantauan terganggu. Nilai yang terlihat adalah data terakhir, bukan pembacaan langsung."
      : `Tidak ada data baru dari alat selama lebih dari ${TELEMETRY_OFFLINE_AFTER_MS / 1000} detik. Angka yang tampil adalah data terakhir, bukan pembacaan langsung.`
    : !hasFurnaceReading
      ? "Pembacaan suhu tungku belum tersedia."
      : isBurning
        ? `Suhu tungku mencapai batas aktif ${thresholds.activeTemp}°C. Pantau indikator gas secara terpisah.`
        : `Suhu tungku di bawah batas aktif ${thresholds.activeTemp}°C. Fase terdeteksi: ${lot.process.toLowerCase()}.`;
  const furanPaused = lot.rules.some(rule => ["FURAN_PROCESS_IDLE", "FURAN_COOLING_UNEVALUATED", "FURAN_IDLE_STACK_UNKNOWN"].includes(rule));
  const risk = offline ? { label: "OFFLINE", tone: "caution" as const } : riskPresentation(lot.furanIndex, fresh, furanPaused);
  const monitoring = offline ? { label: "OFFLINE", tone: "caution" as const } : monitoringPresentation(lot.severity);
  const visibleNavItems = isAdmin ? navItems : navItems.filter(item => item.id !== "pengaturan" && item.id !== "pengguna");

  async function saveLimits(values: Thresholds) {
    if (!isAdmin) return;
    setSettingsMessage("Menyimpan pengaturan...");
    try {
      const response = await fetch("/api/thresholds", {
        method: "PUT", cache: "no-store", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values)
      });
      if (response.status === 401) { window.location.replace("/login"); return; }
      const result = await response.json() as { message?: string; thresholds?: Thresholds };
      if (!response.ok || !result.thresholds) throw new Error(result.message ?? "Gagal menyimpan ambang.");
      setThresholds(result.thresholds);
      setThresholdDraft(Object.fromEntries(thresholdKeys.map(key => [key, String(result.thresholds![key])])) as ThresholdDraft);
      setThresholdDraftDirty(false);
      setSettingsMessage("Pengaturan berhasil disimpan di server untuk semua pengguna.");
    } catch (error) {
      setSettingsMessage(error instanceof Error ? error.message : "Server tidak dapat dihubungi.");
    }
  }
  async function applyThresholdSettings() {
    const values = Object.fromEntries(thresholdKeys.map(key => [key, Number(thresholdDraft[key])])) as Thresholds;
    if (thresholdKeys.some(key => !thresholdDraft[key].trim() || !Number.isFinite(values[key]) || values[key] < 0)) {
      setSettingsMessage("Isi seluruh ambang dengan angka yang valid."); return;
    }
    if (values.transitionTemp >= values.activeTemp || values.activeTemp <= 0 ||
        values.coWarning <= 0 || values.vocWarning <= 0 || values.riskWarning > 100) {
      setSettingsMessage("Pastikan suhu transisi lebih rendah dari suhu aktif, ambang gas positif, dan indeks maksimal 100."); return;
    }
    await saveLimits(values);
  }
  async function resetThresholds() {
    await saveLimits({ ...DEFAULT_THRESHOLDS });
  }
  async function logout() {
    setLogoutError("");
    try {
      const response = await fetch("/api/logout", { method: "POST", cache: "no-store", credentials: "same-origin" });
      if (!response.ok) throw new Error("Logout belum berhasil.");
      window.location.replace("/login");
    } catch {
      setLogoutError("Gagal keluar. Periksa koneksi lalu coba lagi.");
    }
  }

  return (
    <div className={"app-shell" + (offline ? " telemetry-offline" : "")}>
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-logo" aria-hidden="true"><img src="/adi-logo.png" width={120} height={76} alt="" /></div>
          <div><strong>ADI Smart Incinerator</strong><span>PEMANTAUAN SUHU &amp; GAS</span></div>
        </div>
        <nav className="side-nav">
          {visibleNavItems.map(item => {
            const Icon = item.icon;
            return <button key={item.id} className={tab === item.id ? "active" : ""} onClick={() => setTab(item.id)}><Icon size={18} />{item.label}</button>;
          })}
        </nav>
        <div className="sidebar-footer">
          <div className="mini-status"><span className={fresh && !webIssue ? "status-dot" : "offline-dot"} /> {connectionLabel}</div>
          <div className="account-role-meta"><ShieldCheck size={15} /><span>{isAdmin ? "ADMIN" : "USER · OPERATOR"}<small>{username}</small></span></div>
          {isAdmin && <a href="/admin/control-panel" className="primary-button sidebar-control-link"><Cpu size={17}/>Device Console</a>}
          <button className="logout-button" onClick={logout}><LogOut size={17} /> Keluar</button>
          {logoutError && <p className="logout-error" role="alert">{logoutError}</p>}
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="mobile-brand"><img src="/adi-logo.png" width={120} height={76} alt="" /><span>ADI Smart Incinerator</span></div>
          <div className="topbar-heading"><p className="topbar-overline">ADI SMART INCINERATOR <span>/</span> PEMANTAUAN LINGKUNGAN</p><h1>{visibleNavItems.find(item => item.id === tab)?.label}</h1></div>
          <div className="top-actions">
            <span className="account-role-chip" aria-label={"Hak akses: " + (isAdmin ? "Admin" : "Operator")}><ShieldCheck size={13}/>{isAdmin ? "ADMIN" : "USER / OPERATOR"}</span>
            <span className="live-badge"><span className={fresh && !webIssue ? "status-dot" : "offline-dot"} /> {connectionLabel}</span>

          </div>
        </header>

        {tab === "beranda" && (
          <div className="page-grid">
            <section className="project-context">
              <div className="project-context-main"><div className="project-context-icon"><MapPin size={19} /></div>
                <div><span className="project-context-label">Lokasi instalasi</span><strong>Desa Caturharjo, Pandak, Bantul</strong></div>
              </div>
            </section>
            <section className={"hero-status burn-" + burnTone} aria-label="Status aktivitas pembakaran">
              <div className="hero-status-main">
                <div className="hero-icon-wrap"><Flame size={26} /></div>
                <div><p className="section-kicker">Status proses pembakaran</p>
                  <div className="combustion-state">{burnLabel}</div>
                  <p className="muted">{burnDescription}</p>
                  <span className="burn-legend">{offline ? "Kuning = koneksi/data terputus · Status pembakaran tidak dapat dipastikan" : "Merah = pembakaran berlangsung · Hijau = pembakaran belum aktif"}</span>
                </div>
              </div>
              <div className="hero-side">
                <div className="hero-mini hero-temperature-mini"><span>Suhu tungku</span><strong>{display("furnace")} °C</strong><small className="hero-sensor-caption">{fresh&&!webIssue&&latest?.furnace!=null?"Dipantau terus-menerus":"Pembacaan terakhir"}</small></div>
                <div className="hero-mini hero-gas-mini"><span>Gas CO</span><strong>{display("co")} ppm</strong>{gasMeta}</div>
                <div className={"hero-time hero-connection "+(fresh&&!webIssue?"is-connected":offline||webIssue?"is-disconnected":"is-waiting")}><div className="hero-connection-state"><Wifi size={16}/><b>{webIssue?"KONEKSI WEB TERGANGGU":fresh?"ALAT TERHUBUNG":offline?"ALAT TIDAK TERHUBUNG":"MENUNGGU KONEKSI ALAT"}</b></div><small>Komunikasi terakhir dengan server</small><time dateTime={latest?.receivedAt}>{formatClock(latest?.receivedAt)}</time><small>Berbeda dari waktu pengukuran gas.</small></div>
              </div>
            </section>
            <IncineratorVisual lastGasSample={lastGasSample} latest={latest} fresh={fresh} riskIndex={lot.furanIndex} riskPaused={furanPaused} connectionIssue={webIssue} />
            <section className="panel full-span lot-overview" aria-label="Penjelasan sederhana keadaan alat">
              <div className="lot-overview-copy">
                <p className="section-kicker">JrAI Model · ARTI PEMBACAAN SEKARANG</p>
                <h2>{operatorReport.headline}</h2>
                <p>{operatorReport.subheading}</p>
              </div>
              <button className="secondary-button lot-insight-action" type="button" onClick={() => setTab("ai")}>
                Baca penjelasan lengkap
              </button>
            </section>
            <div className="section-title-row inc-legacy-metric-title"><div><p className="section-kicker">PEMANTAUAN SENSOR</p><h2>Parameter utama</h2></div></div>
            <section className="metric-grid inc-legacy-metrics" aria-label="Lima indikator utama">
              <MetricCard title="Suhu pembakaran" value={display("furnace")} unit="°C" icon={Flame} note="Sensor suhu tungku" tone="furnace" offline={offline} />
              <MetricCard title="Suhu cerobong" value={display("stack")} unit="°C" icon={Thermometer} note="Sensor suhu keluaran" tone="stack" offline={offline} />
              <MetricCard title="Gas CO" value={display("co")} unit="ppm" icon={Gauge} gasMeta={gasMeta} tone="co" offline={false} />
              <MetricCard title="Gas VOC" value={display("voc")} unit="ppm" icon={BarChart3} gasMeta={gasMeta} tone="voc" offline={false} />
              <article className={"metric-card furan-card risk-border-" + risk.tone}>
                <div className="metric-card-head"><div className="metric-icon"><Activity size={18} /></div><span className={"furan-level status-label risk-" + risk.tone}>{risk.label}</span></div>
                <div className="metric-body"><span className="metric-label">Prediksi risiko furan</span>
                  <div className="metric-value">{fresh ? formatNumber(lot.furanIndex, 0) : "—"}<small>/100</small></div>
                  <div className="furan-track" role="meter" aria-label="Skor prediksi risiko furan dari analisis suhu dan gas" aria-valuemin={0} aria-valuemax={100} aria-valuenow={fresh && lot.furanIndex !== null ? lot.furanIndex : undefined} aria-valuetext={!fresh ? "Analisis tidak tersedia, menunggu data sensor terbaru" : furanPaused ? "Pembakaran tidak aktif; indeks furan tidak dinilai" : undefined}>
                    <span className={"risk-fill risk-" + risk.tone} style={{ width: (fresh && lot.furanIndex !== null ? lot.furanIndex : 0) + "%" }} />
                  </div>
                  <div className="prediction-note"><strong>{!fresh ? "ANALISIS DIJEDA" : furanPaused ? "TIDAK MEMBAKAR · ANALISIS DIJEDA" : lot.furanIndex === null ? "DATA BELUM LENGKAP" : "HASIL PEMANTAUAN"}</strong><span>{!fresh ? "Menunggu data sensor terbaru" : furanPaused ? "Tungku belum cukup panas untuk analisis. Ini bukan berarti furan nol." : lot.furanIndex === null ? "Menunggu suhu tungku, CO, dan VOC" : "Indikator proses dari suhu dan gas"}</span></div>
                </div>
              </article>
            </section>
            <section className="panel extra-metrics inc-legacy-extra" aria-labelledby="extra-metrics-title">
              <div className="panel-heading">
                <div><p className="section-kicker">Pemantauan lingkungan</p><h2 id="extra-metrics-title">Parameter lingkungan dan gas lainnya</h2></div>
              </div>
              <div className="metric-grid">
                <MetricCard title="Suhu lingkungan" value={display("ambient")} unit="°C" icon={Cloud} tone="ambient" offline={offline} />
                <MetricCard title="Kelembapan" value={display("humidity")} unit="%" icon={Wind} tone="humidity" offline={offline} />
                <MetricCard title="Gas H₂" value={display("h2")} unit="ppm" icon={Activity} gasMeta={gasMeta} tone="h2" offline={false} />
                <MetricCard title="Indikator asap" value={display("smoke", 3)} unit="dB/m" icon={Wind} tone="smoke" offline={offline} />
              </div>
            </section>
            <section className="panel chart-panel full-span">
              <div className="panel-heading"><div><p className="section-kicker">Grafik telemetry</p><h2>Tren suhu</h2></div><span className="chip">TEMPERATURE / °C</span></div>
              {showChart ? <TelemetryTrendChart data={chartData} gaps={liveGaps} keys={["furnaceTrend","stackTrend"]} range={liveDomain} live/> : <p className="no-data">Grafik akan tersedia setelah beberapa pembacaan diterima.</p>}
            </section>
            <section className="panel simple-alert-panel">
              <div className="panel-heading"><div><p className="section-kicker">Pemantauan otomatis</p><h2>Perlu diperhatikan</h2></div><AlertTriangle size={20} /></div>
              <EventList events={lot.events} live={fresh} gasAvailable={["co","h2","voc"].every(k=>gasReading(latest,k as "co"|"h2"|"voc")!==null)} />
            </section>
            <section className="panel device-summary">
              <div className="panel-heading"><div><p className="section-kicker">Konektivitas</p><h2>Status perangkat</h2></div><ShieldCheck size={19} /></div>
              <div className="device-grid">
                <DevicePill name={virtualSource ? "Pengirim virtual" : "Alat pengirim data"} active={fresh} status={fresh ? "Data diterima" : offline ? "OFFLINE" : "Menunggu koneksi"} />
                <DevicePill name="Sensor suhu" active={sensorActive("furnace","stack")} status={sensorActive("furnace","stack") ? "Pembacaan tersedia" : "Belum terbaca"} />
                <DevicePill name="Sensor gas" active={gasState === "ready" && sensorActive("co","voc","h2")} status={gasStateLabel} />
                <DevicePill name="Sensor lingkungan" active={sensorActive("ambient","humidity")} status={sensorActive("ambient","humidity") ? "Pembacaan tersedia" : "Belum terbaca"} />
                <DevicePill name="Penyimpanan" active={storageReady} status={storageReady ? "Endpoint tersedia" : "Konfigurasi diperlukan"} />
              </div>
            </section>
          </div>
        )}

        {tab === "vision" && <VisionMonitor />}

        {tab === "riwayat" && <section className="page-grid">
          <div className="panel full-span archive-controls">
            <div className="panel-heading">
              <div><p className="section-kicker">Penyimpanan berkelanjutan</p><h2>Arsip Sensor · Retensi 7 Hari</h2></div>
              <span className="chip">LOG / 10 DETIK</span>
            </div>
            <p className="muted">Data lama otomatis dihapus setelah 7 hari. Pilih jumlah hari terakhir atau tanggal tertentu. Grafik menampilkan ringkasan agar tetap ringan; file CSV berisi rekaman aslinya.</p>
            <div className="archive-toolbar">
              <label className="archive-field">Pilih rentang
                <select value={archiveMode} onChange={event => setArchiveMode(event.target.value as "rolling" | "dates")}>
                  <option value="rolling">Hari terakhir</option>
                  <option value="dates">Tanggal khusus</option>
                </select>
              </label>
              {archiveMode === "rolling" ?
                <label className="archive-field">Lama data
                  <select value={archiveDays} onChange={event => setArchiveDays(Number(event.target.value))}>
                    {[1,2,3,4,5,6,7].map(days => <option key={days} value={days}>{days} hari</option>)}
                  </select>
                </label> :
                <>
                  <label className="archive-field">Dari tanggal
                    <input type="date" value={archiveFromDate} onChange={event => setArchiveFromDate(event.target.value)} />
                  </label>
                  <label className="archive-field">Sampai tanggal
                    <input type="date" value={archiveToDate} min={archiveFromDate || undefined}
                      onChange={event => setArchiveToDate(event.target.value)} />
                  </label>
                </>
              }
              <button className="secondary-button archive-action" type="button"
                onClick={() => setArchiveRefresh(value => value + 1)} disabled={archiveBusy || !archiveRange.query}>
                <RefreshCcw size={15}/> Muat ulang
              </button>
              <button className="primary-button archive-action" type="button"
                onClick={() => void downloadArchiveCsv()} disabled={exportBusy || !archiveRange.query}>
                <Download size={16}/> {exportBusy ? "Menyusun CSV..." : "Download CSV / Excel"}
              </button>
            </div>
            <div className="archive-meta">
              <strong>{archiveBusy ? "Memuat..." : archiveTotal.toLocaleString("id-ID") + " REKAMAN"}</strong>
              <span>Unduh CSV untuk melihat riwayat lengkap.</span>
            </div>
            {(archiveError || archiveRange.error) && <p role="alert" className="user-feedback user-feedback-error">{archiveError || archiveRange.error}</p>}
          </div>
          <div className="panel full-span history-plot"><div className="panel-heading"><div><p className="section-kicker">Riwayat sensor</p><h2>Suhu pembakaran dan cerobong</h2></div><span className="chip">°C</span></div>
             
             {showArchiveChart && archiveDomain ? <TelemetryTrendChart data={archiveChartData} gaps={archiveGaps} keys={["furnaceTrend","stackTrend"]} range={archiveDomain}/> : <p className="no-data">Belum ada rekaman untuk ditampilkan.</p>}
           </div>
           <div className="panel full-span history-plot"><div className="panel-heading"><div><p className="section-kicker">Parameter gas</p><h2>Tren Gas Pembakaran</h2><p className="muted">CO, H₂, VOC · Kurva tren dihaluskan</p></div><span className="chip">ppm</span></div>
             {showArchiveChart && archiveDomain ? <TelemetryTrendChart data={gasChartData} gaps={archiveGaps} keys={["coTrend","h2Trend","vocTrend"]} range={archiveDomain}/> : <p className="no-data">Belum ada rekaman untuk ditampilkan.</p>}
           </div>
           <div className="panel full-span history-plot"><div className="panel-heading"><div><p className="section-kicker">Kondisi lingkungan</p><h2>Suhu udara</h2></div><span className="chip">°C</span></div>
             {showArchiveChart && archiveDomain ? <TelemetryTrendChart data={archiveChartData} gaps={archiveGaps} keys={["ambientTrend"]} range={archiveDomain}/> : <p className="no-data">Belum ada rekaman untuk ditampilkan.</p>}
           </div>
           <div className="panel full-span history-plot"><div className="panel-heading"><div><p className="section-kicker">Kondisi lingkungan</p><h2>Kelembapan lingkungan</h2></div><span className="chip">% RH</span></div>
             
             {showArchiveChart && archiveDomain ? <TelemetryTrendChart data={archiveChartData} gaps={archiveGaps} keys={["humidityTrend"]} range={archiveDomain} yMax={100}/> : <p className="no-data">Belum ada rekaman untuk ditampilkan.</p>}
           </div>
           <div className="panel full-span history-plot"><div className="panel-heading"><div><p className="section-kicker">JrAI Model</p><h2>Perkiraan risiko furan</h2></div><span className="chip">0–100</span></div>
             {showArchiveChart && archiveDomain ? <TelemetryTrendChart data={archiveChartData} gaps={archiveGaps} keys={["furanTrend"]} range={archiveDomain} yMax={100}/> : <p className="no-data">Belum ada rekaman untuk ditampilkan.</p>}
           </div>
            <div className="panel full-span history-plot combined-panel"><div className="panel-heading"><div><p className="section-kicker">Analisis lintas parameter</p><h2>Ringkasan Semua Grafik</h2></div><span className="chip">8 PARAMETER</span></div>
              {archiveDomain ? <CombinedHistoryChart data={archiveChartData} gasData={gasChartData} gaps={archiveGaps} range={archiveDomain} disabled={archiveBusy||!!archiveError||!!archiveRange.error}/> : <p className="no-data">Belum ada riwayat untuk diringkas.</p>}
            </div>
           </section>}

        {tab === "ai" && <section className="page-grid">
          <div className="panel full-span ai-analysis">
            <div className="panel-heading"><div><p className="section-kicker">JrAI Model</p><h2>Analisis pembakaran</h2></div><BrainCircuit size={24} /></div>
            <div className="analysis-score-row">
              <div><span>Status pembakaran</span><strong className={"process-text process-" + burnTone}>{burnLabel}</strong></div>
              <div><span>Status pemantauan</span><strong className={"status-label risk-" + monitoring.tone}>{monitoring.label}</strong></div>
              <div><span>Indikator proses furan</span><strong><span className={"status-label risk-" + risk.tone}>{risk.label}</span> {fresh && lot.furanIndex !== null ? formatNumber(lot.furanIndex,0) + " / 100" : "—"}</strong></div>
              <div><span>Parameter tersedia</span><strong>{lot.validSensorCount} / 8 PARAMETER</strong></div>
            </div>
            <div className="lot-report">
              <div className="lot-report-headline">
                <p className="section-kicker">RINGKASAN KONDISI ALAT</p>
                <h3>{operatorReport.headline}</h3>
                <p>{operatorReport.subheading}</p>
                <small>{operatorReport.time ? "Komunikasi terakhir: " + formatClock(operatorReport.time) : "Belum ada data dari alat"}</small>
              </div>
              <div className="lot-insight-grid">
                {operatorReport.insights.map(insight =>
                  <article key={insight.id} className={"lot-insight lot-insight-" + insight.tone}>
                    <div className="lot-insight-header"><h4>{insight.label}</h4><span>{insight.status}</span></div>
                    <p className="lot-insight-meaning">{insight.meaning}</p>
                    <p className="lot-insight-detail">{insight.explanation}</p>
                    <div className="lot-insight-next"><strong>Yang bisa dicek</strong><p>{insight.action}</p></div>
                  </article>
                )}
              </div>
              <div className="lot-quick-actions">
                <h3>Yang sebaiknya dilakukan berikutnya</h3>
                <ol>{operatorReport.actions.map(action => <li key={action}>{action}</li>)}</ol>
              </div>
              <p className="lot-data-note">{operatorReport.note}</p>
            </div>
            <div className="analysis-copy">
              <h3>Ringkasan kondisi</h3><p>{lot.summary}</p>
              <h3>Tindakan yang disarankan</h3>
              <div className="lot-recommendations">
                {lot.recommendations.map((rec, index) => <p key={index}><span>{String(index+1).padStart(2,"0")}</span>{rec}</p>)}
              </div>
              <h3>Kondisi yang terdeteksi</h3>
              <div className="rule-list">{lot.rules.map(rule => <span className="rule-tag" key={rule}>{readableRule(rule)}</span>)}</div>
            </div>
            <div className="prototype-note">JrAI Model membantu memantau pembakaran. Skor furan bukan hasil pengukuran kadar furan. Pemeriksaan emisi tetap memerlukan uji laboratorium.</div>
          </div>
        </section>}

        {tab === "alarm" && <section className="page-grid">
          <div className="panel full-span"><div className="panel-heading"><div><p className="section-kicker">Notifikasi proses</p><h2>Peringatan parameter</h2></div><Bell size={22} /></div>
            <EventList events={lot.events} live={fresh} gasAvailable={["co","h2","voc"].every(k=>gasReading(latest,k as "co"|"h2"|"voc")!==null)} />
            <p className="data-origin-note">Ambang bersifat pengaturan pemantauan internal; gunakan prosedur keselamatan dan pemeriksaan emisi yang berlaku untuk keputusan operasional.</p>
          </div>
        </section>}

        {tab === "perangkat" && <section className="page-grid">
          <div className="panel full-span"><div className="panel-heading"><div><p className="section-kicker">Perangkat & jaringan</p><h2>Koneksi perangkat</h2></div><Wifi size={22} /></div>
            <div className="device-table">
              <div className="device-table-row header"><span>Perangkat</span><span>Antarmuka</span><span>Status</span><span>Komunikasi / pengukuran terakhir</span></div>
              <div className="device-table-row"><strong>{virtualSource ? "Pengirim virtual" : "Alat pengirim data"}</strong><span>Koneksi data internet</span><span>{fresh ? "Terhubung" : "Tidak terhubung"}</span><span>{formatClock(latest?.receivedAt)}</span></div>
              <div className="device-table-row"><strong>Suhu tungku &amp; cerobong</strong><span>Kabel sensor</span><span>{sensorActive("furnace","stack") ? "Data tersedia" : "Belum terbaca"}</span><span>—</span></div>
              <div className="device-table-row"><strong>Sensor gas</strong><span>Kabel sensor</span><span>{gasStateLabel}</span><span>{formatClock(lastGasSample?.measuredAt)}</span></div>
              <div className="device-table-row"><strong>Sensor lingkungan</strong><span>Kabel sensor</span><span>{sensorActive("ambient","humidity") ? "Data tersedia" : "Belum terbaca"}</span><span>—</span></div>
              <div className="device-table-row"><strong>Penyimpanan data</strong><span>Server pemantauan</span><span>{storageReady ? "Siap" : "Belum dikonfigurasi"}</span><span>—</span></div>
            </div>
          </div>
        </section>}

        {isAdmin && tab === "pengguna" && <section className="page-grid"><UserManagement owner={username} /></section>}

        {isAdmin && tab === "pengaturan" && <section className="page-grid">
          <section className="panel full-span" aria-label="Pemeliharaan jarak jauh">
            <div className="panel-heading"><div><p className="section-kicker">Khusus pengelola · Diagnostik</p><h2>Pemeliharaan JRAIoT</h2></div><Cpu size={22}/></div>
            <p className="muted">Panel ini hanya membaca keadaan terakhir yang dilaporkan alat. Kontrol tersedia melalui kanal terpisah jika firmware dan konfigurasi mendukung.</p>
            <div className="device-table">
              <div className="device-table-row"><strong>Identitas alat</strong><span>{latest?.deviceId??"—"}</span><span>{webIssue?"Koneksi web terganggu":fresh?"Terhubung":"Belum ada data terkini"}</span><span>{formatClock(latest?.receivedAt)}</span></div>
              <div className="device-table-row"><strong>Daya sensor gas · DO1</strong><span>{latest?.gasSampling?(latest.gasSampling.powerOn?"Perintah ON":"Perintah OFF"):"Belum dilaporkan"}</span><span>{gasStateLabel}</span><span>Belum ada umpan balik tegangan fisik</span></div>
              <div className="device-table-row"><strong>Siklus gas</strong><span>{latest?.gasSampling?latest.gasSampling.cycleIntervalSec/60+" menit (nominal)":"Mode berkala belum dilaporkan"}</span><span>{latest?.gasSampling?"Retry siklus: "+latest.gasSampling.retryCount:"—"}</span><span>{latest?.gasSampling?.nextSampleAt?"Jadwal daya ON berikutnya: "+formatClock(latest.gasSampling.nextSampleAt):"Jadwal belum tersedia"}</span></div>
              <div className="device-table-row"><strong>Komunikasi sensor gas</strong><span>{latest?.sensors?.zeh100?"Total error: "+latest.sensors.zeh100.errors:"Belum dilaporkan"}</span><span>{latest?.sensors?.zeh100?.dataValid?"Data valid pada rekaman":"Data belum valid pada rekaman"}</span><span>{formatClock(lastGasSample?.measuredAt)}</span></div>
              <div className="device-table-row"><strong>Kontrol manual &amp; OTA</strong><span>Lihat panel Remote Management</span><span>Memerlukan firmware dan validasi lokal</span><span>OTA masih riset</span></div>
            </div>
            <p className="data-origin-note">DO1 hanya mengendalikan suplai Winsen melalui COM–NC, bukan pembakaran. Perintah daya berbeda dari hasil pengukuran tegangan. Data gas berkala bukan pengganti pemantauan keselamatan kontinu.</p>
          </section>
          <section className="panel full-span settings-panel control-panel-shortcut" aria-label="JRAIoT Device Console">
            <div className="control-panel-shortcut-copy"><div className="panel-heading"><div><p className="section-kicker">Engineering · Admin</p><h2>JRAIoT Device Console</h2></div></div><p className="muted">Kontrol I/O, konfirmasi perintah, diagnostik jaringan dan firmware.</p></div>
            <a className="primary-button control-panel-shortcut-link" href="/admin/control-panel"><Cpu size={17} aria-hidden="true"/> Buka Device Console</a>
          </section>
          <div className="panel full-span settings-panel"><div className="panel-heading"><div><p className="section-kicker">Khusus pengelola</p><h2>Ambang analisis proses</h2></div><Settings size={22} /></div>
            <p className="muted">Perubahan ambang disimpan di server dan berlaku untuk semua Operator. Batas ini hanya digunakan untuk pemantauan, bukan standar emisi resmi atau pengendali mesin.</p>
            <div className="settings-grid">{thresholdKeys.map(key => <label key={key}>{thresholdLabels[key]}
              <input inputMode="decimal" value={thresholdDraft[key]} onChange={event => {
                const raw = event.target.value;
                if (!/^\d*(\.\d*)?$/.test(raw)) return;
                setThresholdDraft(prev => ({ ...prev, [key]: raw }));
                setThresholdDraftDirty(true);
                setSettingsMessage("");
              }} />
            </label>)}</div>
            <div className="settings-actions">
              <button className="primary-button" onClick={applyThresholdSettings}>Simpan ambang</button>
              <button className="secondary-button" onClick={resetThresholds}>Kembali ke nilai awal</button>
              {settingsMessage && <span className="settings-message">{settingsMessage}</span>}
            </div>
          </div>
        </section>}
        <footer className="site-footer">
          <div className="footer-main"><span className="footer-dot" /><span>© {new Date().getFullYear()} <strong>ADI Smart Incinerator</strong> · Omah Inovasi Universitas Ahmad Dahlan</span></div>
          <div className="footer-sub">Didukung melalui Program Hibah Bestari · LPDP</div>
        </footer>
      </main>
      <nav className="mobile-nav" aria-label="Menu dashboard">
        {visibleNavItems.map(item => {
          const Icon = item.icon;
          return <button key={item.id} className={tab === item.id ? "active" : ""} onClick={() => setTab(item.id)}><Icon size={19} /><span>{item.id === "ai" ? "Analisis" : item.label}</span></button>;
        })}
        {isAdmin&&<a href="/admin/control-panel" style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:4,fontSize:10}}><Cpu size={19}/>Console</a>}
        <button type="button" onClick={logout} aria-label="Keluar dari dashboard"><LogOut size={19} /><span>Keluar</span></button>
      </nav>
    </div>
  );
}
