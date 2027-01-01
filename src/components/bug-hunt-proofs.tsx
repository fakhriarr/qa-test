"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/affect/button";
import { ButtonLink } from "@/components/affect/button-link";
import { Card } from "@/components/affect/card";
import { HttpError } from "@/components/api-client";
import type { BugHuntProofClient } from "@/components/bug-hunt-client";
import type { BugHuntProof, BugHuntProofDeleteResult } from "@/contracts/bug-hunt-proofs";

type DeleteNotice = { message: string; failedBugs?: string[]; error?: boolean };

function deleteSummary({ deletedCount, failed }: BugHuntProofDeleteResult): DeleteNotice {
  return {
    message: `${deletedCount} gambar terhapus.${failed.length ? ` ${failed.length} gambar gagal dihapus.` : ""}`,
    failedBugs: failed.map(item => item.bugId),
    error: failed.length > 0,
  };
}

function deleteError(error: unknown, proof?: BugHuntProof): DeleteNotice {
  if (!proof && error instanceof HttpError && error.status === 503 && error.code === "PROOF_DELETE_FAILED") {
    const details = error.details as BugHuntProofDeleteResult | undefined;
    if (details?.deletedCount === 0 && Array.isArray(details.failed) && details.failed.length > 0 &&
      details.failed.every(item => typeof item?.bugId === "string")) return deleteSummary(details);
  }
  return {
    message: proof ? `Gambar bukti ${proof.bugId} gagal dihapus. Coba lagi.`
      : "Penghapusan semua gambar gagal. Periksa daftar terbaru sebelum mencoba lagi.",
    error: true,
  };
}

function ProofRow({ proof, disabled, remove }: { proof: BugHuntProof; disabled: boolean; remove: () => void }) {
  const [copyStatus, setCopyStatus] = useState("");
  const publicUrl = proof.state === "ready" ? proof.publicUrl : null;

  useEffect(() => {
    if (!copyStatus) return;
    const timer = window.setTimeout(() => setCopyStatus(""), 3000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus("Link disalin.");
    } catch {
      setCopyStatus("Link gagal disalin. Gunakan Buka untuk menyalin dari tab baru.");
    }
  }

  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="flex min-w-0 flex-auto items-center gap-3">
        {publicUrl && (
          <img src={publicUrl} loading="lazy" referrerPolicy="no-referrer" alt={`Bukti bug ${proof.bugId}`}
            className="h-14 w-20 shrink-0 rounded-md border border-border object-contain" />
        )}
        <div className="min-w-0 text-[13px] [overflow-wrap:anywhere]">
          <strong>{proof.bugId}</strong>
          {proof.state === "pending" && <p className="text-muted">Unggahan belum selesai</p>}
          {proof.state === "deleting" && <p className="text-muted">Penghapusan belum selesai</p>}
          {publicUrl && <p className="text-muted" role="status">{copyStatus}</p>}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {publicUrl && <>
          <ButtonLink reload href={publicUrl} variant="secondary" size="sm" target="_blank" rel="noopener noreferrer"
            aria-label={`Buka gambar ${proof.bugId} di tab baru`}>Buka</ButtonLink>
          <Button type="button" variant="secondary" size="sm" aria-label={`Salin link gambar ${proof.bugId}`}
            onClick={() => void copyLink(publicUrl)}>Salin link</Button>
        </>}
        <Button type="button" variant="destructive" size="sm" disabled={disabled} onClick={remove}
          aria-label={proof.state === "deleting" ? `Coba hapus lagi gambar ${proof.bugId}` : `Hapus gambar ${proof.bugId}`}>
          {proof.state === "deleting" ? "Coba hapus lagi" : "Hapus"}
        </Button>
      </div>
    </li>
  );
}

export default function BugHuntProofs({ runId, client, sessionSignal, initialProofs, onAuthFailure }: {
  runId: string;
  client: BugHuntProofClient;
  sessionSignal?: AbortSignal;
  initialProofs?: BugHuntProof[];
  onAuthFailure?: (error: unknown) => boolean;
}) {
  const hasInitialProofs = initialProofs !== undefined;
  const [proofs, setProofs] = useState<BugHuntProof[]>(initialProofs ?? []);
  const [loading, setLoading] = useState(!hasInitialProofs);
  const [loadError, setLoadError] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState<DeleteNotice | null>(null);
  const activeSignal = useRef<AbortSignal | null>(null);

  const load = useCallback(async (signal: AbortSignal) => {
    if (signal.aborted) return;
    setLoading(true);
    setLoadError(false);
    try {
      const { proofs } = await client.list(runId, signal);
      if (!signal.aborted) setProofs(proofs);
    } catch (error) {
      if (!signal.aborted && !onAuthFailure?.(error)) setLoadError(true);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [client, onAuthFailure, runId]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = sessionSignal ? AbortSignal.any([controller.signal, sessionSignal]) : controller.signal;
    activeSignal.current = signal;
    setDeleting(false);
    if (!hasInitialProofs) void load(signal);
    return () => controller.abort();
  }, [hasInitialProofs, load, sessionSignal]);

  async function remove(proof?: BugHuntProof) {
    const signal = activeSignal.current;
    if (!signal || signal.aborted || loading || deleting) return;
    const question = proof ? `Hapus gambar bukti ${proof.bugId}?` : "Hapus semua gambar bukti pada run ini?";
    if (!window.confirm(`${question}\n\nTautan yang sudah disalin ke laporan tidak akan bisa dibuka lagi (404).`)) return;
    setDeleting(true);
    setNotice(null);
    let result: DeleteNotice;
    try {
      if (proof) {
        const { deleted } = await client.deleteOne(runId, proof.publicId, signal);
        result = { message: deleted ? `Gambar bukti ${proof.bugId} terhapus.` : `Gambar bukti ${proof.bugId} sudah tidak ada.` };
      } else {
        result = deleteSummary(await client.deleteAll(runId, signal));
      }
    } catch (error) {
      if (signal.aborted || onAuthFailure?.(error)) return;
      result = deleteError(error, proof);
    }
    if (signal.aborted) return;
    setNotice(result);
    await load(signal);
    if (!signal.aborted) setDeleting(false);
  }

  const busy = loading || deleting;
  return (
    <Card as="section" className="panel" aria-labelledby="hunt-proofs">
      <div className="panel-head">
        <div>
          <h2 id="hunt-proofs" className="text-[14px] font-medium">Gambar bukti per bug</h2>
          <p className="panel-lede">Siapa pun yang punya link bisa melihat gambar ini.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" size="sm" disabled={busy}
            onClick={() => { if (activeSignal.current) void load(activeSignal.current); }}>Muat ulang gambar</Button>
          <Button type="button" variant="destructive" size="sm" disabled={busy || proofs.length === 0}
            onClick={() => void remove()}>Hapus semua gambar</Button>
        </div>
      </div>
      {deleting && !loading && !notice && <p className="text-[13px] text-muted" role="status">Menghapus gambar bukti…</p>}
      {loading && <p className="text-[13px] text-muted" role="status">Memuat gambar bukti…</p>}
      {loadError && <p className="banner banner-error" role="alert">Gagal memuat daftar gambar bukti. Muat ulang untuk melihat status terbaru.</p>}
      {notice && (
        <div className={`banner ${notice.error ? "banner-error" : "banner-info"}`} role={notice.error ? "alert" : "status"}>
          <p>{notice.message}</p>
          {!!notice.failedBugs?.length && <ul className="mt-1 list-disc pl-5 [overflow-wrap:anywhere]" aria-label="Gambar yang gagal dihapus">
            {notice.failedBugs.map(bugId => <li key={bugId}>{bugId}</li>)}
          </ul>}
        </div>
      )}
      {proofs.length > 0 ? (
        <ul className="divide-y divide-border border-y border-border" aria-label="Daftar gambar bukti">
          {proofs.map(proof => <ProofRow key={proof.publicId} proof={proof} disabled={busy} remove={() => void remove(proof)} />)}
        </ul>
      ) : !busy && !loadError && <p className="text-[13px] text-muted">Belum ada gambar bukti.</p>}
    </Card>
  );
}
