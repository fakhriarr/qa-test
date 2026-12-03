"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { BugReportDraft } from "@/contracts/testing";
import { apiRequest, errorText, HttpError } from "@/components/api-client";
import DashboardShell from "@/components/dashboard-shell";
import type { SessionContext } from "@/components/session-gate";
import { formatDateTime, shortId } from "@/components/ui";

export default function BugDraftDetail({ bugDraftId, context }: { bugDraftId: string; context: SessionContext }) {
  const { user, signal, onAuthFailure, onLogout } = context;

  const [draft, setDraft] = useState<BugReportDraft | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setState("loading");
    setError("");
    try {
      const result = await apiRequest<{ bugDraft: BugReportDraft }>(
        `/testing/bug-drafts/${encodeURIComponent(bugDraftId)}`,
        { signal },
      );
      setDraft(result.bugDraft);
      setState("ready");
    } catch (caught) {
      if (signal.aborted || onAuthFailure(caught)) return;
      if (caught instanceof HttpError && caught.status === 404) {
        setState("missing");
        return;
      }
      setError(errorText(caught));
      setState("error");
    }
  }, [bugDraftId, signal, onAuthFailure]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state === "loading") {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <div className="empty-box" role="status"><strong>Memuat draf Bug Report…</strong></div>
      </DashboardShell>
    );
  }

  if (state === "missing") {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <section className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="missing-bug-title">
          <p className="eyebrow">DRAF BUG REPORT</p>
          <h1 id="missing-bug-title">Draf tidak ditemukan</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[0.88rem] leading-[1.55]">Draf Bug Report ini tidak tersedia untuk akunmu, atau tautannya salah.</p>
          <div className="actions"><Link className="button button-primary" href="/testing">Kembali ke Automation Testing</Link></div>
        </section>
      </DashboardShell>
    );
  }

  if (state === "error" || !draft) {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <section className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="error-bug-title">
          <p className="eyebrow">DRAF BUG REPORT</p>
          <h1 id="error-bug-title">Draf belum dapat dimuat</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[0.88rem] leading-[1.55]">{error}</p>
          <div className="actions">
            <button type="button" className="button button-primary" onClick={() => void load()}>Coba lagi</button>
            <Link className="button button-quiet" href="/testing">Kembali ke Automation Testing</Link>
          </div>
        </section>
      </DashboardShell>
    );
  }

  const linkedRuns = draft.linkedRunIds && draft.linkedRunIds.length > 0
    ? draft.linkedRunIds
    : [draft.latestRunId];
  const isFixtureDraft = draft.environment === "synthetic_fixture";

  return (
    <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
      <section className="page-header" aria-labelledby="bug-title">
        <div className="page-header-copy">
          <p className="eyebrow">DRAF BUG REPORT · #{shortId(draft.bugDraftId)}</p>
          <h1 id="bug-title">{draft.title}</h1>
          <p className="page-subtitle">
            Case <strong className="mono">{draft.caseKey}</strong> · Skenario <span className="mono">{draft.scenarioId}</span>
            {" · "}Dibuat {formatDateTime(draft.createdAt)} · Diperbarui {formatDateTime(draft.updatedAt)}
          </p>
        </div>
        <div className="page-header-actions">
          <Link className="button button-quiet" href="/testing">Kembali ke Automation Testing</Link>
        </div>
      </section>

      <section className="panel flex items-center justify-between gap-[18px] flex-wrap px-[20px] py-[16px] mb-[18px]" aria-label="Status draf bug">
        <div className="flex items-center gap-[10px]">
          <span className="text-[0.78rem] font-semibold text-muted">Status draf</span>
          <span className="artifact-badge artifact-badge-draft">Draft</span>
        </div>
        <div className="flex items-center gap-[10px]">
          <span className="text-[0.78rem] font-semibold text-muted">Lingkungan</span>
          <span className={`artifact-badge ${isFixtureDraft ? "artifact-badge-draft" : "artifact-badge-version"}`}>
            {isFixtureDraft ? "Fixture sintetis" : "Staging terdaftar"}
          </span>
        </div>
        <div className="flex items-center gap-[10px]">
          <span className="text-[0.78rem] font-semibold text-muted">Kemunculan</span>
          <strong className="mono">{draft.occurrenceCount}× sesi</strong>
        </div>
      </section>

      {isFixtureDraft ? (
        <div className="banner banner-warn" role="note">
          <strong>Draf dari sesi fixture sintetis — bukan bug situs target asli.</strong>
          <p>
            Draf ini dideduplikasi otomatis berdasarkan identitas kegagalan. Pengulangan sesi yang gagal pada case yang sama menautkan sesi baru ke draf ini tanpa membuat draf ganda.
          </p>
        </div>
      ) : (
        <div className="banner banner-info" role="note">
          <strong>Draf dari sesi environment staging terdaftar (skenario tetap baca-saja).</strong>
          <p>
            Draf ini dibuat hanya dari kegagalan assertion yang memiliki bukti (gangguan koneksi dicatat Terblokir dan tidak membuat draf).
          </p>
        </div>
      )}

      <section className="panel" aria-labelledby="bug-details-title">
        <h2 id="bug-details-title">Detail kegagalan &amp; bukti</h2>
        <dl className="m-0 mt-[14px] grid gap-[10px]">
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[0.76rem] font-semibold">Expected</dt>
            <dd className="m-0 text-[0.84rem] text-ink min-w-0 preserve-lines">{draft.expected || "—"}</dd>
          </div>
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[0.76rem] font-semibold">Actual</dt>
            <dd className="m-0 text-[0.84rem] text-ink min-w-0 preserve-lines">{draft.actual || "—"}</dd>
          </div>
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[0.76rem] font-semibold">Bukti</dt>
            <dd className="m-0 text-[0.84rem] text-ink min-w-0 preserve-lines">{draft.evidenceSummary || "—"}</dd>
          </div>
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[0.76rem] font-semibold">Sesi tertaut</dt>
            <dd className="m-0 text-[0.84rem] text-ink min-w-0">
              <ul className="list-none m-0 p-0 flex flex-wrap gap-[10px]">
                {linkedRuns.map(runId => (
                  <li key={runId}>
                    <Link className="link-button mono" href={`/testing/${runId}`}>
                      Sesi #{shortId(runId)}
                    </Link>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
      </section>
    </DashboardShell>
  );
}
