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
        <section className="panel state-card" aria-labelledby="missing-bug-title">
          <p className="eyebrow">DRAF BUG REPORT</p>
          <h1 id="missing-bug-title">Draf tidak ditemukan</h1>
          <p className="auth-description">Draf Bug Report ini tidak tersedia untuk akunmu, atau tautannya salah.</p>
          <div className="actions"><Link className="button button-primary" href="/testing">Kembali ke Automation Testing</Link></div>
        </section>
      </DashboardShell>
    );
  }

  if (state === "error" || !draft) {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <section className="panel state-card" aria-labelledby="error-bug-title">
          <p className="eyebrow">DRAF BUG REPORT</p>
          <h1 id="error-bug-title">Draf belum dapat dimuat</h1>
          <p className="auth-description">{error}</p>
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

      <section className="panel detail-status-strip" aria-label="Status draf bug">
        <div className="status-pair">
          <span>Status draf</span>
          <span className="artifact-badge artifact-badge-draft">Draft</span>
        </div>
        <div className="status-pair">
          <span>Lingkungan</span>
          <span className={`artifact-badge ${isFixtureDraft ? "artifact-badge-draft" : "artifact-badge-version"}`}>
            {isFixtureDraft ? "Fixture sintetis" : "Staging terdaftar"}
          </span>
        </div>
        <div className="status-pair">
          <span>Kemunculan</span>
          <strong className="mono">{draft.occurrenceCount}× sesi</strong>
        </div>
      </section>

      {isFixtureDraft ? (
        <div className="banner banner-warn fixture-banner" role="note">
          <strong>Draf dari sesi fixture sintetis — bukan bug situs target asli.</strong>
          <p>
            Draf ini dideduplikasi otomatis berdasarkan identitas kegagalan. Pengulangan sesi yang gagal pada case yang sama menautkan sesi baru ke draf ini tanpa membuat draf ganda.
          </p>
        </div>
      ) : (
        <div className="banner banner-info fixture-banner" role="note">
          <strong>Draf dari sesi environment staging terdaftar (skenario tetap baca-saja).</strong>
          <p>
            Draf ini dibuat hanya dari kegagalan assertion yang memiliki bukti (gangguan koneksi dicatat Terblokir dan tidak membuat draf).
          </p>
        </div>
      )}

      <section className="panel" aria-labelledby="bug-details-title">
        <h2 id="bug-details-title">Detail kegagalan &amp; bukti</h2>
        <dl className="summary-list bug-summary-list">
          <div>
            <dt>Expected</dt>
            <dd className="preserve-lines">{draft.expected || "—"}</dd>
          </div>
          <div>
            <dt>Actual</dt>
            <dd className="preserve-lines">{draft.actual || "—"}</dd>
          </div>
          <div>
            <dt>Bukti</dt>
            <dd className="preserve-lines">{draft.evidenceSummary || "—"}</dd>
          </div>
          <div>
            <dt>Sesi tertaut</dt>
            <dd>
              <ul className="linked-runs-list">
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
