"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { errorText, HttpError } from "@/components/api-client";
import { bugHuntClient } from "@/components/bug-hunt-client";
import type { Brief, BugHuntClient, Draft, Focus, HuntEnvironment, HuntRun, Scan, Snapshot, Target, RunCursor } from "@/components/bug-hunt-client";
import BugHuntRun, { focusLabel } from "@/components/bug-hunt-run";
import BugHuntTargets from "@/components/bug-hunt-targets";
import { dispatchAction, isReportReady, mergeScanTargets, validHuntUrl } from "@/components/bug-hunt-scope";
import { bugHuntPublicUrl } from "@/contracts/bug-hunt";
import DashboardShell from "@/components/dashboard-shell";
import SessionGate, { type SessionContext } from "@/components/session-gate";

type Operation = "scan" | "save" | "start" | "status" | "download" | "reload" | "list" | "dispatch";
type DraftRevision = Pick<Draft, "draftId" | "revision">;
type StartAttempt = DraftRevision & { key: string; snapshot: Snapshot };
const emptyBrief: Brief = { environmentId: "", startUrl: "", prohibitions: [], instructions: "", focus: [] };
const focuses: Focus[] = ["functional", "visual", "content"];

function friendlyError(error: unknown) {
  if (error instanceof HttpError) {
    const messages: Record<string, string> = {
      SETUP_REQUIRED: "Konfigurasi aplikasi belum siap. Hubungi operator untuk menyiapkan layanan Bug Hunt.",
      WEBHOOK_UNCONFIGURED: "Jalur pengiriman Bug Analyst belum dikonfigurasi. Draf tetap tersimpan; hubungi operator, lalu coba lagi.",
      SCAN_UNAVAILABLE: "Halaman tidak dapat dipindai. Tambahkan dan pilih target manual untuk melanjutkan.",
      DISPATCH_IN_PROGRESS: "Pengiriman masih diproses. Periksa status beberapa saat lagi sebelum merekonsiliasi.",
      ARTIFACT_NOT_READY: "Laporan belum siap. Periksa status; unggahan file dapat dilanjutkan tanpa mengulang hunting.",
    };
    if (messages[error.code]) return messages[error.code];
  }
  return errorText(error);
}

export function ConnectedBugHuntWorkspace({ environments, fixture }: {
  environments: HuntEnvironment[];
  fixture: boolean;
}) {
  return <SessionGate>{context => <BugHuntWorkspace client={bugHuntClient} environments={environments}
    context={context} fixture={fixture} />}</SessionGate>;
}

function scopeFrom(brief: Brief, prohibitions: string, targets: Target[]) {
  return {
    ...brief,
    startUrl: brief.startUrl.trim(),
    instructions: brief.instructions.trim(),
    prohibitions: prohibitions.split(/\r?\n/u).map(line => line.trim()).filter(Boolean),
    targets: targets.filter(target => target.selected),
  };
}

export default function BugHuntWorkspace({ client, environments, context, fixture = false }: {
  client: BugHuntClient;
  environments: HuntEnvironment[];
  context?: SessionContext;
  fixture?: boolean;
}) {
  const [brief, setBrief] = useState(emptyBrief);
  const [prohibitions, setProhibitions] = useState("");
  const [targets, setTargets] = useState<Target[]>([]);
  const [scanInfo, setScanInfo] = useState<Pick<Scan, "partial" | "warnings"> | null>(null);
  const [issue, setIssue] = useState<{ operation: Operation; message: string } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [retryStart, setRetryStart] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [started, setStarted] = useState<{ runId: string; snapshot: Snapshot } | null>(null);
  const [run, setRun] = useState<HuntRun | null>(null);
  const [history, setHistory] = useState<HuntRun[]>([]);
  const [cursor, setCursor] = useState<RunCursor>(null);
  const [savedNotice, setSavedNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  const draft = useRef<DraftRevision | null>(null);
  const attempt = useRef<StartAttempt | null>(null);
  const selectedCount = targets.filter(target => target.selected).length;
  const editorLocked = Boolean(operation || conflict || retryStart);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (fixture || !client.listRuns) return;
    const controller = new AbortController();
    const signal = context ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
    void client.listRuns(null, signal).then(page => {
      if (!signal.aborted) { setHistory(page.runs); setCursor(page.nextCursor); }
    }).catch(error => {
      if (!signal.aborted && !context?.onAuthFailure(error)) setIssue({ operation: "list", message: friendlyError(error) });
    });
    return () => controller.abort();
  }, [client, fixture, context?.user.id, context?.signal]);

  useEffect(() => {
    if (!started || run?.status === "ready" || run?.status === "failed" || operation || issue?.operation === "status") return;
    const timer = window.setTimeout(refresh, 5000);
    return () => window.clearTimeout(timer);
  }, [started, run, operation, issue]);

  async function perform(task: Operation, action: (signal: AbortSignal) => Promise<void>) {
    if (request.current || context?.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    const signal = context ? AbortSignal.any([controller.signal, context.signal]) : controller.signal;
    setOperation(task);
    setIssue(null);
    try {
      await action(signal);
    } catch (error) {
      if (signal.aborted || context?.onAuthFailure(error)) return;
      const stale = error instanceof HttpError && error.code === "REVISION_CONFLICT";
      if (stale && (task === "scan" || task === "save" || task === "start")) setConflict(true);
      setIssue({ operation: task, message: friendlyError(error) });
    } finally {
      request.current = null;
      if (!signal.aborted) setOperation(null);
    }
  }

  function validate(task: "scan" | "save" | "start", scope: Snapshot) {
    let message = "";
    if (!validHuntUrl(scope.startUrl)) message = "Masukkan URL HTTPS yang valid tanpa kredensial.";
    else if (!fixture && !bugHuntPublicUrl.safeParse(scope.startUrl).success) message = "Gunakan URL HTTPS publik lengkap (misalnya https://example.com/) tanpa query, fragmen, port, atau kredensial.";
    else if (!environments.some(environment => environment.environmentId === scope.environmentId)) message = "Pilih environment yang tersedia untuk Bug Hunt.";
    else if (scope.prohibitions.length > 25) message = "Masukkan maksimal 25 baris larangan.";
    else if (scope.prohibitions.some(line => line.length > 2000)) message = "Batasi setiap baris larangan hingga 2.000 karakter.";
    else if (task === "start" && scope.targets.length === 0) message = "Pilih minimal satu target.";
    else if (task === "start" && scope.focus.length === 0) message = "Pilih minimal satu fokus.";
    if (message) setIssue({ operation: task, message });
    return !message;
  }

  async function saveDraft(nextBrief: Brief, signal: AbortSignal) {
    const current = draft.current;
    if (!current) {
      const created = await client.createDraft({ brief: nextBrief, targets }, signal);
      draft.current = created;
      return created;
    }
    const saved = await client.saveDraft(current.draftId, { revision: current.revision, brief: nextBrief, targets }, signal);
    const updated = { draftId: current.draftId, revision: saved.revision };
    draft.current = updated;
    return updated;
  }

  function changeScope(nextBrief: Brief) {
    setBrief(nextBrief);
    setTargets([]);
    setScanInfo(null);
    setIssue(null);
    setSavedNotice("");
  }

  function save() {
    const { targets: _selectedTargets, ...nextBrief } = scopeFrom(brief, prohibitions, targets);
    if (editorLocked || !validate("save", { ...nextBrief, targets: [] })) return;
    void perform("save", async signal => {
      await saveDraft(nextBrief, signal);
      if (!signal.aborted) setSavedNotice("Draf tersimpan.");
    });
  }

  function scan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { targets: _selectedTargets, ...nextBrief } = scopeFrom(brief, prohibitions, targets);
    if (editorLocked || !validate("scan", { ...nextBrief, targets: [] })) return;
    setScanInfo(null);
    void perform("scan", async signal => {
      const current = await saveDraft(nextBrief, signal);
      const result = await client.scan(current.draftId, current.revision, signal);
      if (signal.aborted) return;
      const merged = mergeScanTargets(targets, result.targets);
      draft.current = { ...current, revision: result.revision };
      setTargets(merged.targets);
      setScanInfo({
        partial: result.partial || merged.omitted,
        warnings: merged.omitted ? [...result.warnings, "Sebagian kandidat tidak masuk dalam batas 100 target."] : result.warnings,
      });
    });
  }

  function start() {
    const snapshot = scopeFrom(brief, prohibitions, targets);
    if (!retryStart && (editorLocked || !validate("start", snapshot))) return;
    void perform("start", async signal => {
      let pending = attempt.current;
      if (!pending) {
        const { targets: _selectedTargets, ...nextBrief } = snapshot;
        const saved = await saveDraft(nextBrief, signal);
        pending = { ...saved, key: crypto.randomUUID(), snapshot };
        attempt.current = pending;
      }
      let runId: string;
      try {
        ({ runId } = await client.startRun(pending.draftId, pending.revision, pending.key, signal));
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof HttpError) || (error.status >= 500 && !["SETUP_REQUIRED", "WEBHOOK_UNCONFIGURED"].includes(error.code))) setRetryStart(true);
        else {
          setRetryStart(false);
          attempt.current = null;
        }
        throw error;
      }
      if (signal.aborted) return;
      setStarted({ runId, snapshot: pending.snapshot });
      setRetryStart(false);
      attempt.current = null;
      const loaded = await client.getRun(runId, signal);
      if (!signal.aborted) setRun(loaded);
    });
  }

  function refresh() {
    if (!started) return;
    void perform("status", async signal => {
      const loaded = await client.getRun(started.runId, signal);
      if (!signal.aborted) setRun(loaded);
    });
  }

  function list(more = false) {
    if (!client.listRuns) return;
    void perform("list", async signal => {
      const page = await client.listRuns!(more ? cursor : null, signal);
      if (!signal.aborted) {
        setHistory(previous => more ? [...previous, ...page.runs.filter(item => !previous.some(old => old.runId === item.runId))] : page.runs);
        setCursor(page.nextCursor);
      }
    });
  }

  function openRun(id: string) {
    void perform("status", async signal => {
      const loaded = await client.getRun(id, signal);
      if (!signal.aborted) { setRun(loaded); setStarted({ runId: id, snapshot: loaded.snapshot }); }
    });
  }

  function dispatch() {
    const action = dispatchAction(run);
    if (!run || !action || !client.dispatch) return;
    void perform("dispatch", async signal => {
      await client.dispatch!(run.runId, action, signal);
      const loaded = await client.getRun(run.runId, signal);
      if (!signal.aborted) setRun(loaded);
    });
  }

  function newDraft() {
    if (request.current) return;
    setStarted(null); setRun(null); draft.current = null; attempt.current = null;
    setBrief(emptyBrief); setProhibitions(""); setTargets([]); setScanInfo(null);
    setConflict(false); setRetryStart(false); setIssue(null); setSavedNotice("");
  }

  function reloadDraft() {
    const current = draft.current;
    if (!current) return;
    void perform("reload", async signal => {
      const latest = await client.getDraft(current.draftId, signal);
      if (signal.aborted) return;
      draft.current = { draftId: latest.draftId, revision: latest.revision };
      setBrief(latest.brief);
      setProhibitions(latest.brief.prohibitions.join("\n"));
      setTargets(latest.targets);
      setScanInfo(null);
      setConflict(false);
    });
  }

  function download() {
    if (!isReportReady(run)) return;
    void perform("download", signal => client.download(run.runId, signal));
  }

  const errorBanner = issue && <p className="banner banner-error" role="alert">{issue.message}</p>;
  const snapshot = run?.snapshot ?? started?.snapshot;

  return (
    <DashboardShell active="bug-hunt" userEmail={context?.user.email} onLogout={context?.onLogout}>
      <section className="page-header" aria-labelledby="hunt-title">
        <div className="page-header-copy">
          <h1 id="hunt-title">Bug Hunt</h1>
          <p>Siapkan cakupan pemeriksaan Fungsional, Tampilan, dan Konten untuk Bug Analyst.</p>
        </div>
      </section>
      {fixture && <p className="banner banner-warn">Mode fixture lokal. Gunakan <code>https://bug-hunt.example.test/</code> dan environment Staging fixture. Hasil dan template XLSX adalah simulasi nonresmi.</p>}
      {!fixture && client.listRuns && <section className="panel mb-5" aria-label="Riwayat hunting">
        <div className="panel-head"><h2 className="text-base font-semibold">Riwayat hunting</h2>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="button button-quiet" disabled={Boolean(operation)} onClick={() => list()}>Muat riwayat</button>
            {snapshot && <button type="button" className="button button-quiet" disabled={Boolean(operation)} onClick={newDraft}>Draf baru</button>}
          </div>
        </div>
        {history.length === 0 && <p className="text-sm text-muted">Belum ada run yang dimuat.</p>}
        <ul className="divide-y divide-border">{history.map(item => <li key={item.runId} className="py-2">
          <button type="button" className="button button-quiet max-w-full text-left [overflow-wrap:anywhere]" disabled={Boolean(operation)} onClick={() => openRun(item.runId)}>
            {item.snapshot.startUrl} · {item.status}
          </button>
        </li>)}</ul>
        {cursor && <button type="button" className="button button-quiet mt-2" disabled={Boolean(operation)} onClick={() => list(true)}>Muat lebih banyak</button>}
      </section>}
      {issue?.operation === "list" && !snapshot && errorBanner}

      {snapshot ? (
        <>
          {errorBanner}
          <BugHuntRun run={run} snapshot={snapshot}
            environmentName={environments.find(item => item.environmentId === snapshot.environmentId)?.name ?? snapshot.environmentId}
            refresh={refresh} refreshing={Boolean(operation)} download={download} downloading={operation === "download"}
            dispatch={client.dispatch && !fixture ? dispatch : undefined} />
        </>
      ) : (
        <>
          {environments.length === 0 && <p className="banner banner-warn">Cakupan Bug Hunt belum dapat dimulai. Daftar environment dengan otorisasi QA belum terhubung.</p>}
          {conflict && <div className="banner banner-warn" role="alert">
            <p>Draf sudah berubah. Memuat revisi terbaru akan menggantikan edit lokal pada halaman ini.</p>
            <button type="button" className="button button-quiet mt-2" onClick={reloadDraft} disabled={Boolean(operation)}>
              {operation === "reload" ? "Memuat revisi…" : "Muat revisi terbaru"}
            </button>
          </div>}
          {(issue?.operation === "reload" || issue?.operation === "save" || issue?.operation === "status") && errorBanner}
          <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <form className="panel" onSubmit={scan} aria-labelledby="hunt-brief">
              <h2 id="hunt-brief" className="mb-4 text-base font-semibold">Brief pemeriksaan</h2>
              <fieldset disabled={editorLocked || environments.length === 0} className="min-w-0">
                <label className="field">
                  <span className="field-label">URL awal</span>
                  <input type="url" className="input" required maxLength={2048} value={brief.startUrl}
                    onChange={event => changeScope({ ...brief, startUrl: event.target.value })} />
                </label>
                <label className="field">
                  <span className="field-label">Environment</span>
                  <select className="input select" required value={brief.environmentId}
                    onChange={event => changeScope({ ...brief, environmentId: event.target.value })}>
                    <option value="">Pilih environment</option>
                    {environments.map(item => <option key={item.environmentId} value={item.environmentId}>{item.name}</option>)}
                  </select>
                  {targets.length > 0 && <small className="mt-1 text-muted">Mengubah environment atau URL awal akan mereset target.</small>}
                </label>
                <label className="field">
                  <span className="field-label">Larangan tambahan</span>
                  <textarea className="input textarea" rows={3} value={prohibitions} onChange={event => setProhibitions(event.target.value)}
                    aria-describedby="hunt-prohibitions-help" />
                  <small id="hunt-prohibitions-help" className="mt-1 text-muted">Satu larangan per baris, misalnya jangan submit formulir. Kebijakan environment tetap berlaku.</small>
                </label>
                <div className="flex flex-wrap gap-2">
                  <button type="submit" className="button button-primary">{operation === "scan" ? "Memindai…" : "Scan target"}</button>
                  <button type="button" className="button button-quiet" onClick={save}>{operation === "save" ? "Menyimpan…" : "Simpan draf"}</button>
                </div>
                {savedNotice && <p className="mt-2 text-sm" role="status">{savedNotice}</p>}
              </fieldset>
            </form>

            <section className="panel" aria-labelledby="hunt-targets">
              <h2 id="hunt-targets" className="text-base font-semibold">Target pemeriksaan</h2>
              <p className="panel-lede mb-4">Scan baca-saja membaca satu halaman. Konten yang membutuhkan JavaScript bisa terlewat. Pemicu popup dideteksi tanpa membuka popup.</p>
              {operation === "scan" && <p className="banner banner-info" role="status">Sedang memindai kandidat target…</p>}
              {issue?.operation === "scan" && (
                <div className="banner banner-error" role="alert"><strong>Scan gagal</strong><p>{issue.message}</p><p>Anda tetap bisa menambah target manual jika draf dapat diedit.</p></div>
              )}
              {scanInfo && (
                <div className={`banner ${scanInfo.partial ? "banner-warn" : "banner-info"}`} role="status">
                  <strong>{scanInfo.partial ? "Hasil scan parsial" : "Scan selesai"}</strong>
                  {scanInfo.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
                  {scanInfo.partial && <p>Tinjau kandidat dan tambahkan target yang terlewat secara manual.</p>}
                </div>
              )}
              <fieldset disabled={editorLocked || environments.length === 0} className="min-w-0">
                <BugHuntTargets key={JSON.stringify([brief.startUrl, brief.environmentId])} targets={targets}
                  startUrl={brief.startUrl.trim()} onChange={setTargets} />
              </fieldset>
            </section>
          </div>

          <section className="panel mt-5" aria-labelledby="hunt-scope">
            <h2 id="hunt-scope" className="mb-4 text-base font-semibold">Cakupan hunting</h2>
            <fieldset disabled={editorLocked || environments.length === 0} className="mb-4">
              <legend className="field-label">Fokus pemeriksaan</legend>
              <div className="flex flex-wrap gap-x-5">
                {focuses.map(focus => <label key={focus} className="inline-flex min-h-[44px] items-center gap-2 text-sm">
                  <input type="checkbox" className="accent-brand" checked={brief.focus.includes(focus)} onChange={event => {
                    const checked = event.target.checked;
                    setBrief(previous => ({ ...previous, focus: checked
                      ? [...previous.focus, focus] : previous.focus.filter(item => item !== focus) }));
                  }} />{focusLabel[focus]}
                </label>)}
              </div>
              <label className="field mt-3">
                <span className="field-label">Instruksi tambahan (opsional)</span>
                <textarea className="input textarea" rows={3} maxLength={2000} value={brief.instructions}
                  onChange={event => setBrief({ ...brief, instructions: event.target.value })} />
              </label>
            </fieldset>
            {issue?.operation === "start" && errorBanner}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="m-0 text-sm text-muted" role="status">{selectedCount} target dipilih. Cakupan dikunci saat hunting dimulai.</p>
              <button type="button" className="button button-primary" onClick={start}
                disabled={Boolean(operation || conflict || environments.length === 0)}>
                {operation === "start" ? "Memulai hunting…" : retryStart ? "Coba lagi pengiriman run" : "Mulai Hunting"}
              </button>
            </div>
          </section>
        </>
      )}
    </DashboardShell>
  );
}
