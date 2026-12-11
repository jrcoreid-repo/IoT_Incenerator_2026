import { Activity, CameraOff, Clock3, Eye, Info, Radio, VideoOff } from "lucide-react";

const visionMetrics = [
  { label: "Luas segmentasi asap", value: "—", detail: "Persentase area mask pada area pengamatan", icon: Activity },
  { label: "Tingkat deteksi AI", value: "—", detail: "Confidence deteksi YOLO", icon: Eye },
  { label: "Update terakhir", value: "—", detail: "Waktu hasil analisis diterima", icon: Clock3 }
];

// V0.1 design only: keep every measurement unavailable until a real
// inference result is received. No synthetic percentages or timestamps.
export default function VisionMonitor() {
  return (
    <section className="vision-page" aria-label="Pantauan visual asap cerobong">
      <header className="vision-intro">
        <div>
          <p className="section-kicker">JRAIoT VISION</p>
          <h2>Pantauan Asap Cerobong</h2>
          <p>Pantauan gambar dan hasil segmentasi AI.</p>
        </div>
        <span className="vision-stage-badge"><span className="vision-stage-dot" /> DALAM PERSIAPAN</span>
      </header>

      <div className="vision-layout">
        <section className="vision-video-panel" aria-label="Gambar terbaru cerobong">
          <div className="vision-video-top">
            <div className="vision-camera-name"><span className="vision-camera-icon"><VideoOff size={16} /></span><span>CAM 01 <small>·</small> CEROBONG</span></div>
            <span className="vision-offline-label"><span /> BELUM TERHUBUNG</span>
          </div>
          <div className="vision-video-center">
            <div className="vision-camera-placeholder"><CameraOff size={33} strokeWidth={1.65}/></div>
            <h3>Belum ada gambar</h3>
            <p>Gambar terbaru akan tampil setelah server vision menerima gambar.</p>
          </div>
          <div className="vision-video-bottom">
            <span><Radio size={14} /> MENUNGGU GAMBAR</span>
            <span>JRAIoT VISION / CAM 01</span>
          </div>
        </section>

        <aside className="vision-analysis-panel">
          <div className="vision-analysis-header">
            <div><p className="section-kicker">JRAI VISION</p><h3>Hasil segmentasi</h3></div>
            <span className="vision-pending-icon"><Eye size={20}/></span>
          </div>
          <div className="vision-metric-grid">
            {visionMetrics.map(({ label, value, detail, icon: Icon }, index) => (
              <div className="vision-metric" key={label} style={index === 2 ? { gridColumn: "1 / -1" } : undefined}>
                <div className="vision-metric-heading"><span>{label}</span><Icon size={15} aria-hidden="true" /></div>
                <strong className="vision-metric-empty">{value}</strong>
                <small>{detail}</small>
              </div>
            ))}
          </div>
          <div className="vision-data-state"><Info size={17} /><p>Menunggu hasil analisis. Persentase area mask dan confidence bukan ukuran kadar atau keamanan emisi.</p></div>
        </aside>
      </div>
    </section>
  );
}
