import type { ReactNode } from "react";
import { Card } from "@/components/affect/card";
import { Button } from "@/components/affect/button";
import { Loading, Skeleton } from "@/components/affect/skeleton";
import type { HuntRun, RunStatus, Snapshot } from "@/components/bug-hunt-client";
import { focusLabel, runMode } from "@/components/bug-hunt-policy";
import { ModeBadge } from "@/components/bug-hunt-policy-ui";
import { dispatchAction, isReportReady, NO_VERIFIED_BUGS, verifiedBugCount } from "@/components/bug-hunt-scope";
import { kindLabel } from "@/components/bug-hunt-targets";

export { focusLabel };

const runLabel: Record<RunStatus, string> = {
  handoff_pending: "Menunggu pengiriman ke Bug Analyst",
  scope_locked: "Cakupan terkunci; menunggu pengiriman",
  dispatched: "Terkirim ke Bug Analyst",
  inspecting: "Pemeriksaan berlangsung",
  running: "Pemeriksaan berlangsung",
  failed: "Pemeriksaan gagal",
  result_received: "Hasil pemeriksaan diterima",
  report_pending: "Menunggu laporan XLSX yang valid",
  ready: "Laporan siap",
};

const targetLabel = { checked: "Diperiksa", skipped: "Dilewati", blocked: "Terblokir" };
const deliveryLabel = { not_sent: "Belum dikirim", sending: "Sedang dikirim", accepted: "Diterima layanan",
  failed: "Pengiriman ditolak", unknown: "Hasil pengiriman belum diketahui" };
const actionLabel = { dispatch: "Kirim tugas", retry: "Ulangi pengiriman", reconcile: "Rekonsiliasi pengiriman" };

export function BugHuntRunSkeleton() {
  return (
    <Loading className="space-y-5" label="Memuat detail Bug Hunt…">
      <Card className="panel">
        <div className="panel-head">
          <div>
            <h2 className="text-[14px] font-medium">Status hunting</h2>
            <Skeleton width={132} line={20} />
            <Skeleton width={156} line={20} />
          </div>
          <Skeleton width={110} height={36} radius={8} />
        </div>
        <Skeleton width={220} line={34} />
      </Card>
      <Card className="panel">
        <h2 className="text-[14px] font-medium">Cakupan terkunci</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2" aria-hidden="true">
          {[0, 1, 2, 3, 4].map(field => <div key={field}><Skeleton width={92} line={20} /><Skeleton width="75%" line={20} /></div>)}
        </div>
      </Card>
    </Loading>
  );
}

export default function BugHuntRun({ run, snapshot, environmentName, refresh, refreshing, download, downloading, dispatch, proofs }: {
  run: HuntRun | null;
  snapshot: Snapshot;
  environmentName: string;
  refresh: () => void;
  refreshing: boolean;
  download: () => void;
  downloading: boolean;
  dispatch?: () => void;
  proofs?: ReactNode;
}) {
  const result = run?.result;
  const ready = isReportReady(run);
  const action = dispatchAction(run);
  const targets = new Map(result?.targets.map(target => [target.targetId, target]));
  const labels = new Map(snapshot.targets.map(target => [target.id, target.label]));

  return (
    <div className="space-y-5">
      <Card as="section" className="panel" aria-labelledby="hunt-status">
        <div className="panel-head">
          <div>
            <h2 id="hunt-status" className="text-[14px] font-medium">Status hunting</h2>
            <p className="panel-lede" role="status">{runLabel[run?.status ?? "handoff_pending"]}</p>
            {run?.deliveryStatus && <p className="text-[13px] text-muted">Pengiriman: {deliveryLabel[run.deliveryStatus]}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {action && dispatch && <Button variant="secondary" size="lg" type="button" onClick={dispatch} disabled={refreshing}>{actionLabel[action]}</Button>}
            {!ready && <Button variant="secondary" size="lg" type="button" onClick={refresh} disabled={refreshing}>
              {refreshing ? "Memeriksa status…" : "Periksa status"}
            </Button>}
            {ready && <Button variant="secondary" size="lg" type="button" onClick={download} disabled={downloading}>
              {downloading ? "Menyiapkan unduhan…" : "Unduh XLSX"}
            </Button>}
          </div>
        </div>
        {action === "reconcile" && <p className="text-[13px] text-muted">Rekonsiliasi memakai run dan ID pengiriman yang sama. Tunggu proses pengiriman aktif selesai sebelum mencoba lagi.</p>}
        {run?.status === "report_pending" && <p className="banner banner-info">Menunggu unggahan Bug Report.xlsx dengan 12 kolom resmi. Bug Analyst dapat melanjutkan unggahan file yang sama tanpa mengulang hunting.</p>}
        {run?.error && (
          <div className="banner banner-error" role="alert">
            <strong>{run.status === "report_pending" ? "Unggahan laporan gagal" : "Proses hunting tertunda"}</strong>
            <p>{run.error.message}</p>
            {run.status === "report_pending" && <p>Bug Analyst dapat mengunggah ulang file yang sama untuk run ini. Pemeriksaan tidak perlu diulang.</p>}
          </div>
        )}
        {ready && result && (verifiedBugCount(run) === 0
          ? <p className="banner banner-info">{NO_VERIFIED_BUGS}</p>
          : <p className="banner banner-info">{verifiedBugCount(run)} bug terverifikasi pada cakupan yang diperiksa.</p>)}
      </Card>

      <Card as="section" className="panel" aria-labelledby="hunt-snapshot">
        <h2 id="hunt-snapshot" className="text-[14px] font-medium">Cakupan terkunci</h2>
        <dl className="mt-4 grid min-w-0 gap-4 text-[13px] sm:grid-cols-2">
          <div className="min-w-0"><dt className="field-label">URL awal</dt><dd className="[overflow-wrap:anywhere]">{snapshot.startUrl}</dd></div>
          <div><dt className="field-label">Environment</dt><dd>{environmentName}</dd></div>
          <div><dt className="field-label">Mode</dt><dd><ModeBadge mode={runMode(snapshot)} /></dd></div>
          <div><dt className="field-label">Fokus</dt><dd>{snapshot.focus.map(focus => focusLabel[focus]).join(", ")}</dd></div>
          <div><dt className="field-label">Larangan tambahan</dt>
            <dd>{snapshot.prohibitions.length > 0
              ? <ul className="list-disc space-y-1 pl-4">{snapshot.prohibitions.map((item, index) => <li className="[overflow-wrap:anywhere]" key={index}>{item}</li>)}</ul>
              : "Tidak ada larangan tambahan."}</dd>
          </div>
          {snapshot.instructions && <div className="sm:col-span-2"><dt className="field-label">Instruksi tambahan</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{snapshot.instructions}</dd>
          </div>}
        </dl>
        <h3 className="mt-6 mb-2 font-medium">Status per target</h3>
        <ul className="divide-y divide-border border-y border-border">
          {snapshot.targets.map(target => {
            const checked = targets.get(target.id);
            return (
              <li key={target.id} className="grid gap-1 py-3 text-[13px] sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <strong>{target.label}</strong>
                  <span className="block text-muted">{kindLabel[target.kind]}{target.parentId && ` · ${labels.get(target.parentId) ?? ""}`}</span>
                  <span className="block text-muted">{target.url}</span>
                </div>
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <strong>{checked ? targetLabel[checked.status] : "Menunggu hasil"}</strong>
                  {checked?.reason && <p className="mt-1 text-muted">{checked.reason}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      </Card>

      {result && (result.needsConfirmation.length > 0 || result.nextRunSuggestions.length > 0) && (
        <Card as="section" className="panel space-y-5" aria-label="Catatan pemeriksaan">
          {result.needsConfirmation.length > 0 && <div>
            <h2 className="text-[14px] font-medium">Perlu konfirmasi</h2>
            <ul className="mt-2 space-y-3">
              {result.needsConfirmation.map((item, index) => <li key={index} className="text-[13px] [overflow-wrap:anywhere]">
                <strong>{labels.get(item.targetId)}</strong>
                <p>{item.question}</p><p className="mt-1 text-muted">{item.evidence}</p>
              </li>)}
            </ul>
          </div>}
          {result.nextRunSuggestions.length > 0 && <div>
            <h2 className="text-[14px] font-medium">Saran untuk run berikutnya</h2>
            <ul className="mt-2 space-y-3">
              {result.nextRunSuggestions.map((item, index) => <li key={index} className="text-[13px] [overflow-wrap:anywhere]">
                <strong>{item.label}</strong><p className="text-muted">{item.url}</p><p>{item.reason}</p>
              </li>)}
            </ul>
          </div>}
        </Card>
      )}
      {proofs}
    </div>
  );
}
