"use client";

import { useEffect, useState } from "react";
import { Activity, CameraOff, Clock3, Eye, Info, Radio, VideoOff } from "lucide-react";

type TestImage = { source: "test"; receivedAt: string; jpegBase64: string; analysis?: { areaPercent: number; confidencePercent: number | null; processedAt: string; classes: number[]; elapsedMs: number } };

export default function VisionMonitor() {
  const [latest, setLatest] = useState<TestImage | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(0);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    async function poll() {
      try {
        const response = await fetch("/api/vision/test", { cache: "no-store", signal: controller.signal });
        if (stopped) return;
        if (response.status === 401 || response.status === 403) {
          setLatest(null);
          setFailed(true);
          return;
        }
        if (!response.ok) throw new Error("VISION_READ");
        const data = await response.json() as { latest: TestImage | null };
        if (!stopped) { setLatest(data.latest); setFailed(false); }
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        if (!stopped) { setNow(Date.now()); timer = setTimeout(poll, 10000); }
      }
    }
    void poll();
    return () => { stopped = true; clearTimeout(timer); controller.abort(); };
  }, []);

  const stale = failed || !!latest && now - Date.parse(latest.receivedAt) > 120000;
  const analysis = latest?.analysis;
  const lastUpdate = latest ? new Intl.DateTimeFormat("id-ID", {
    timeZone: "Asia/Jakarta", dateStyle: "short", timeStyle: "medium"
  }).format(new Date(analysis?.processedAt ?? latest.receivedAt)) + " WIB" : "—";
  const metrics = [
    { label: "Area asap", value: analysis ? analysis.areaPercent.toLocaleString("id-ID", {maximumFractionDigits: 1}) + "%" : "—", detail: "Bagian gambar yang terdeteksi sebagai asap", icon: Activity },
    { label: "Tingkat keyakinan AI", value: analysis?.confidencePercent != null ? analysis.confidencePercent.toLocaleString("id-ID", {maximumFractionDigits: 1}) + "%" : "—", detail: "Seberapa yakin sistem mengenali asap", icon: Eye },
    { label: "Update terakhir", value: lastUpdate, detail: analysis ? "Waktu hasil analisis" : "Waktu gambar uji diterima", icon: Clock3 }
  ];

  return (
    <section className="vision-page" aria-label="Pantauan visual asap cerobong">
      <header className="vision-intro">
        <div>
          <p className="section-kicker">JRAIoT VISION</p>
          <h2>Pantauan Asap Cerobong</h2>
          <p>Pantauan gambar dan hasil deteksi asap.</p>
        </div>
        <span className="vision-stage-badge"><span className="vision-stage-dot" /> MODE UJI AI</span>
      </header>
      <div className="vision-layout">
        <section className="vision-video-panel" aria-label="Gambar terbaru cerobong">
          <div className="vision-video-top">
            <div className="vision-camera-name"><span className="vision-camera-icon"><VideoOff size={16} /></span><span>CAM 01 <small>·</small> UJI GAMBAR</span></div>
            <span className="vision-offline-label"><span /> {stale ? "DATA TIDAK TERBARU" : latest ? analysis ? "HASIL AI UJI" : "MENUNGGU ANALISIS" : "MENUNGGU GAMBAR"}</span>
          </div>
          {latest ? (
            <img src={"data:image/jpeg;base64," + latest.jpegBase64} alt="Gambar uji terakhir dari laptop, bukan kamera langsung" style={{ width: "100%", maxHeight: 480, objectFit: "contain" }} />
          ) : (
            <div className="vision-video-center">
              <div className="vision-camera-placeholder"><CameraOff size={33} strokeWidth={1.65}/></div>
              <h3>Belum ada gambar</h3>
              <p>Gambar terbaru akan tampil setelah laptop mengirim gambar uji.</p>
            </div>
          )}
          <div className="vision-video-bottom">
            <span><Radio size={14} /> {stale ? "BELUM ADA PEMBARUAN" : latest ? "FOTO UJI · BUKAN LIVE" : "MENUNGGU GAMBAR"}</span>
            <span>JRAIoT VISION / CAM 01</span>
          </div>
        </section>
        <aside className="vision-analysis-panel">
          <div className="vision-analysis-header">
            <div><p className="section-kicker">JRAI VISION</p><h3>Hasil deteksi asap</h3></div>
            <span className="vision-pending-icon"><Eye size={20}/></span>
          </div>
          <div className="vision-metric-grid">
            {metrics.map(({ label, value, detail, icon: Icon }, index) => (
              <div className="vision-metric" key={label} style={index === 2 ? { gridColumn: "1 / -1" } : undefined}>
                <div className="vision-metric-heading"><span>{label}</span><Icon size={15} aria-hidden="true" /></div>
                <strong className={value === "—" ? "vision-metric-empty" : undefined}>{value}</strong>
                <small>{detail}</small>
              </div>
            ))}
          </div>
          <div className="vision-data-state"><Info size={17} /><p>{stale ? "Data tidak terbaru. " : ""}{analysis ? "Hasil AI uji; pemilihan kelas asap masih perlu validasi. Bukan pengukuran emisi." : "Menunggu hasil analisis AI. Foto ini bukan hasil pengukuran emisi."}</p></div>
        </aside>
      </div>
    </section>
  );
}
