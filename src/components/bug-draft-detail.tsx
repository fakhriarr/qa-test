"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { BugReportDraft } from "@/contracts/testing";
import { EmptyState } from "@/components/affect/empty-state";
import { Spinner } from "@/components/affect/spinner";
import { Card } from "@/components/affect/card";
import { ButtonLink } from "@/components/affect/button-link";
import { Button } from "@/components/affect/button";
import { Badge } from "@/components/affect/badge";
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
        <EmptyState bare style={{ padding: "64px 24px" }} role="status" icon={<Spinner size={18} />} title="Memuat draf Bug Report…" />
      </DashboardShell>
    );
  }

  if (state === "missing") {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <Card as="section" className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="missing-bug-title">
          <p className="eyebrow">DRAF BUG REPORT</p>
          <h1 id="missing-bug-title">Draf tidak ditemukan</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[13px] leading-[1.55]">Draf Bug Report ini tidak tersedia untuk akunmu, atau tautannya salah.</p>
          <div className="actions"><ButtonLink size="lg" href="/testing">Kembali ke Automation Testing</ButtonLink></div>
        </Card>
      </DashboardShell>
    );
  }

  if (state === "error" || !draft) {
    return (
      <DashboardShell active="automation" userEmail={user.email} onLogout={onLogout}>
        <Card as="section" className="panel max-w-[560px] mx-auto my-[40px] p-[28px]" aria-labelledby="error-bug-title">
          <p className="eyebrow">DRAF BUG REPORT</p>
          <h1 id="error-bug-title">Draf belum dapat dimuat</h1>
          <p className="mt-[10px] mb-[20px] text-muted text-[13px] leading-[1.55]">{error}</p>
          <div className="actions">
            <Button type="button" size="lg" onClick={() => void load()}>Coba lagi</Button>
            <ButtonLink variant="secondary" size="lg" href="/testing">Kembali ke Automation Testing</ButtonLink>
          </div>
        </Card>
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
          <ButtonLink variant="secondary" size="lg" href="/testing">Kembali ke Automation Testing</ButtonLink>
        </div>
      </section>

      <Card as="section" className="panel flex items-center justify-between gap-[18px] flex-wrap px-[20px] py-[16px] mb-[18px]" aria-label="Status draf bug">
        <div className="flex items-center gap-[10px]">
          <span className="text-[12px] font-medium text-muted">Status draf</span>
          <Badge tone="warning">Draft</Badge>
        </div>
        <div className="flex items-center gap-[10px]">
          <span className="text-[12px] font-medium text-muted">Lingkungan</span>
          <Badge tone={isFixtureDraft ? "warning" : "info"}>
            {isFixtureDraft ? "Fixture sintetis" : "Staging terdaftar"}
          </Badge>
        </div>
        <div className="flex items-center gap-[10px]">
          <span className="text-[12px] font-medium text-muted">Kemunculan</span>
          <strong className="mono">{draft.occurrenceCount}× sesi</strong>
        </div>
      </Card>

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

      <Card as="section" className="panel" aria-labelledby="bug-details-title">
        <h2 id="bug-details-title">Detail kegagalan &amp; bukti</h2>
        <dl className="m-0 mt-[14px] grid gap-[10px]">
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[12px] font-medium">Expected</dt>
            <dd className="m-0 text-[13px] text-ink min-w-0 preserve-lines">{draft.expected || "—"}</dd>
          </div>
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[12px] font-medium">Actual</dt>
            <dd className="m-0 text-[13px] text-ink min-w-0 preserve-lines">{draft.actual || "—"}</dd>
          </div>
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[12px] font-medium">Bukti</dt>
            <dd className="m-0 text-[13px] text-ink min-w-0 preserve-lines">{draft.evidenceSummary || "—"}</dd>
          </div>
          <div className="grid grid-cols-[150px_minmax(0,1fr)] gap-[12px] items-start max-md:grid-cols-1 max-md:gap-[3px]">
            <dt className="text-muted text-[12px] font-medium">Sesi tertaut</dt>
            <dd className="m-0 text-[13px] text-ink min-w-0">
              <ul className="list-none m-0 p-0 flex flex-wrap gap-[10px]">
                {linkedRuns.map(runId => (
                  <li key={runId}>
                    <ButtonLink variant="ghost" size="sm" className="mono" href={`/testing/${runId}`}>
                      Sesi #{shortId(runId)}
                    </ButtonLink>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
      </Card>
    </DashboardShell>
  );
}
