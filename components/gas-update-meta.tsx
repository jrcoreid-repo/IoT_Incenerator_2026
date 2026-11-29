import type { GasSample } from "@/lib/telemetry";

// Display the installation's local time, independent of the browser timezone.
// Keep the original ISO timestamp available in the time element.
const dateFormat = new Intl.DateTimeFormat("id-ID", {
  day:"2-digit", month:"short", year:"numeric", timeZone:"Asia/Jakarta"
});
const timeFormat = new Intl.DateTimeFormat("id-ID", {
  hour:"2-digit", minute:"2-digit", hour12:false, timeZone:"Asia/Jakarta"
});
export function GasUpdateMeta({ sample, status, tone }: {
  sample: GasSample | null; status: string; tone?: string;
}) {
  const date=sample ? new Date(sample.measuredAt) : null;
  const valid=date !== null && Number.isFinite(date.getTime());
  const auto=status.startsWith("Auto Sample : ");
  const detail=auto?status.slice("Auto Sample : ".length):status;
  const standby=auto && detail==="Sensor standby · Tidak ada indikasi pembakaran";
  return <div className="gas-update-meta">
    <div className="gas-update-time">
      <span className="gas-update-label">Hasil pengukuran gas</span>
      {valid && date && sample ? <time dateTime={sample.measuredAt} title={sample.measuredAt}>{dateFormat.format(date)} · {timeFormat.format(date)} WIB</time>
        : <span className="gas-update-empty">Belum ada hasil pengukuran</span>}
    </div>
    <div className={"gas-update-status"+(tone?" gas-update-"+tone:"")}>
      
      {standby?"Sensor standby":detail==="Menunggu pengukuran berikutnya"?"Menunggu jadwal pengukuran berikutnya":detail}
      {standby && <span className="gas-update-detail">Tidak ada indikasi pembakaran</span>}
    </div>
  </div>;
}
