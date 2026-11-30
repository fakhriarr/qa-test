import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  createAndRunTestingSession,
  downloadTestingRunSourceCsv,
  exportTestingRunCsv,
  getBugReportDraft,
  getTestingCatalog,
  getTestingRun,
  listBugReportDrafts,
  listTestingRuns,
  previewTestingCsv,
} from "../src/server/testing";
import { executeApprovedScenario } from "../src/server/test-scenarios";
import { executeStructuredFixturePlan } from "../src/server/testing-translator";
import type { StructuredFixturePlan } from "../src/contracts/testing";
import type { VersionBytesLoader } from "../src/server/test-runs";
import type { AppConfig } from "../src/server/config";
import { Fault } from "../src/server/errors";

const JOB_ID = "11111111-1111-4111-8111-111111111111";
const EXEC_ID = "22222222-2222-4222-8222-222222222222";
const DELIV_ID = "33333333-3333-4333-8333-333333333333";
const VER_ID = "44444444-4444-4444-8444-444444444444";
const IDEMP_UPLOAD_1 = "55555555-5555-4555-8555-555555555555";
const IDEMP_UPLOAD_2 = "66666666-6666-4666-8666-666666666666";
const IDEMP_JOB_VER = "77777777-7777-4777-8777-777777777777";

const syntheticCsv = [
  "Test Case ID,Module,Title,Expected Result,Priority",
  'FX-REQ-001,Request,"Validasi draf & submit sintetis","Draf valid dan submit lulus",High',
  'FX-FAIL-001,Cart,"=CMD|\' /C calc\'!A0 Banner keranjang kosong","Menampilkan pesan Keranjang belanja kosong",Medium',
  'TC-UNMAPPED-001,Landing,"Cek tombol eksternal https://untrusted.example.invalid","Harus terblokir tanpa skenario",Low',
  'TC-SKIP-001,Auth,"Kasus dilewati pemilik","Dilewati oleh pemilik",Low',
].join("\n") + "\n";

const syntheticCsvBytes = Buffer.from(syntheticCsv, "utf8");
const syntheticCsvSha = createHash("sha256").update(syntheticCsvBytes).digest("hex");

type StoredCsvSource = {
  source_id: string;
  owner_id: string;
  file_name: string;
  sha256: string;
  size_bytes: number;
  raw_csv: string;
  row_count: number;
  document_status: "draft";
  created_at: string;
};

type StoredRun = {
  run_id: string;
  owner_id: string;
  source_kind: "job_version" | "uploaded_csv";
  csv_source_id: string | null;
  job_id: string | null;
  execution_id: string | null;
  deliverable_id: string | null;
  version_id: string | null;
  version_number: number;
  file_name: string;
  file_sha256: string;
  mode: "limited_functional_fixture";
  environment: "synthetic_fixture";
  status: "created" | "running" | "completed" | "failed";
  idempotency_key: string;
  request_fingerprint: string;
  note: string;
  total_cases: number;
  passed_cases: number;
  failed_cases: number;
  blocked_cases: number;
  skipped_cases: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
};

type StoredCase = {
  run_case_id: string;
  run_id: string;
  owner_id: string;
  case_index: number;
  case_key: string;
  case_title: string;
  reference_expected: string;
  scenario_id: string | null;
  scenario_title: string;
  skip_requested: boolean;
  status: "pending" | "passed" | "failed" | "blocked" | "skipped";
  expected_text: string;
  actual_text: string;
  evidence_summary: string;
  block_reason: string;
  action_plan: StructuredFixturePlan | null;
  translation_reason: string;
  duration_ms: number | null;
  started_at: string | null;
  finished_at: string | null;
};

type StoredBugDraft = {
  bug_draft_id: string;
  owner_id: string;
  fingerprint: string;
  status: "draft";
  environment: "synthetic_fixture";
  case_key: string;
  scenario_id: string;
  title: string;
  expected_text: string;
  actual_text: string;
  evidence_summary: string;
  first_run_id: string;
  latest_run_id: string;
  occurrence_count: number;
  created_at: string;
  updated_at: string;
};

type StoredBugLink = {
  bug_draft_id: string;
  run_id: string;
  run_case_id: string;
  owner_id: string;
  linked_at: string;
};

type FakeState = {
  csvSources: StoredCsvSource[];
  runs: StoredRun[];
  cases: StoredCase[];
  bugDrafts: StoredBugDraft[];
  bugLinks: StoredBugLink[];
  seq: { n: number };
};

function makeFakeSupabase(ownerId: string, shared?: FakeState) {
  const state: FakeState = shared ?? {
    csvSources: [],
    runs: [],
    cases: [],
    bugDrafts: [],
    bugLinks: [],
    seq: { n: 1 },
  };
  const nextUuid = () => {
    const n = String(state.seq.n++).padStart(12, "0");
    return `aaaaaaaa-aaaa-4aaa-8aaa-${n}`;
  };

  const TABLE_COLUMNS: Record<string, ReadonlySet<string>> = {
    qa_jobs: new Set(["job_id", "execution_id", "owner_id", "input", "result", "last_error", "delivery_status", "execution_status", "last_sequence", "version", "active_attempt_id", "lease_expires_at", "created_at", "updated_at"]),
    qa_artifacts: new Set(["deliverable_id", "owner_id", "job_id", "execution_id", "kind", "file_name", "size_bytes", "sha256", "ready_at", "object_name", "active_version_id", "active_version_number", "document_status"]),
    qa_artifact_versions: new Set(["version_id", "deliverable_id", "owner_id", "job_id", "execution_id", "version_number", "file_name", "size_bytes", "sha256", "document_status", "revision_note", "object_name", "ready_at", "created_at"]),
    qa_test_runs: new Set(["run_id", "owner_id", "source_kind", "csv_source_id", "job_id", "execution_id", "deliverable_id", "version_id", "version_number", "file_name", "file_sha256", "mode", "environment", "status", "note", "total_cases", "passed_cases", "failed_cases", "blocked_cases", "skipped_cases", "started_at", "finished_at", "created_at", "updated_at"]),
    qa_test_run_cases: new Set(["run_case_id", "run_id", "owner_id", "case_index", "case_key", "case_title", "reference_expected", "scenario_id", "scenario_title", "skip_requested", "status", "expected_text", "actual_text", "evidence_summary", "block_reason", "action_plan", "translation_reason", "duration_ms", "started_at", "finished_at"]),
    qa_testing_csv_sources: new Set(["source_id", "owner_id", "file_name", "size_bytes", "sha256", "row_count", "raw_csv", "document_status", "created_at"]),
    qa_bug_report_drafts: new Set(["bug_draft_id", "owner_id", "fingerprint", "status", "environment", "case_key", "scenario_id", "title", "expected_text", "actual_text", "evidence_summary", "first_run_id", "latest_run_id", "occurrence_count", "created_at", "updated_at"]),
    qa_bug_report_draft_links: new Set(["bug_draft_id", "run_id", "run_case_id", "owner_id", "linked_at"]),
  };

  function queryTable(table: string) {
    const filters: Array<{ col: string; op: "eq" | "in" | "not_null"; val: unknown }> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitCount: number | null = null;
    let columnError: { code: string; message: string } | null = null;

    const execute = () => {
      let rows: Record<string, unknown>[] = [];
      if (table === "qa_test_runs") {
        rows = state.runs.filter(r => r.owner_id === ownerId).map(r => ({ ...r }));
      } else if (table === "qa_test_run_cases") {
        rows = state.cases.filter(c => c.owner_id === ownerId).map(c => ({ ...c }));
      } else if (table === "qa_testing_csv_sources") {
        rows = state.csvSources.filter(s => s.owner_id === ownerId).map(s => ({ ...s }));
      } else if (table === "qa_bug_report_drafts") {
        rows = state.bugDrafts.filter(d => d.owner_id === ownerId).map(d => ({ ...d }));
      } else if (table === "qa_bug_report_draft_links") {
        rows = state.bugLinks.filter(l => l.owner_id === ownerId).map(l => ({ ...l }));
      } else if (table === "qa_artifacts") {
        rows = ownerId === "owner-a"
          ? [{
              deliverable_id: DELIV_ID,
              job_id: JOB_ID,
              kind: "test_case",
              active_version_id: VER_ID,
              ready_at: "2026-11-30T05:00:00.000Z",
            }]
          : [];
      } else if (table === "qa_artifact_versions") {
        rows = ownerId === "owner-a"
          ? [{
              version_id: VER_ID,
              deliverable_id: DELIV_ID,
              job_id: JOB_ID,
              version_number: 1,
              file_name: "cases.csv",
              size_bytes: syntheticCsvBytes.byteLength,
              sha256: syntheticCsvSha,
              document_status: "draft",
              ready_at: "2026-11-30T05:00:00.000Z",
            }]
          : [];
      } else if (table === "qa_jobs") {
        rows = ownerId === "owner-a"
          ? [{ job_id: JOB_ID, input: { targetUrl: "https://staging.example.invalid" }, created_at: "2026-11-30T05:00:00.000Z" }]
          : [];
      }

      for (const f of filters) {
        if (f.op === "eq") {
          rows = rows.filter(row => row[f.col] === f.val);
        } else if (f.op === "in") {
          const list = f.val as unknown[];
          rows = rows.filter(row => list.includes(row[f.col]));
        } else if (f.op === "not_null") {
          rows = rows.filter(row => row[f.col] !== null && row[f.col] !== undefined);
        }
      }
      if (orderCol) {
        const col = orderCol;
        rows.sort((a, b) => {
          const av = String(a[col] ?? "");
          const bv = String(b[col] ?? "");
          return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
        });
      }
      if (limitCount !== null) {
        rows = rows.slice(0, limitCount);
      }
      return rows;
    };

    const builder = {
      select(cols?: string) {
        const allowed = TABLE_COLUMNS[table];
        if (cols && allowed) {
          for (const rawCol of cols.split(",").map(c => c.trim()).filter(Boolean)) {
            if (!allowed.has(rawCol)) {
              columnError = { code: "42703", message: `column ${table}.${rawCol} does not exist` };
              break;
            }
          }
        }
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.push({ col, op: "eq", val });
        return builder;
      },
      in(col: string, val: unknown[]) {
        filters.push({ col, op: "in", val });
        return builder;
      },
      not(col: string, op: string, val: unknown) {
        if (op === "is" && val === null) {
          filters.push({ col, op: "not_null", val: null });
        }
        return builder;
      },
      order(col: string, opts?: { ascending?: boolean }) {
        orderCol = col;
        orderAsc = opts?.ascending !== false;
        return builder;
      },
      limit(n: number) {
        limitCount = n;
        return builder;
      },
      async maybeSingle() {
        if (columnError) return { data: null, error: columnError };
        const rows = execute();
        return { data: rows[0] ?? null, error: null };
      },
      then(resolve: (value: { data: Record<string, unknown>[] | null; error: { code: string; message: string } | null }) => void) {
        if (columnError) {
          resolve({ data: null, error: columnError });
          return;
        }
        resolve({ data: execute(), error: null });
      },
    };
    return builder;
  }

  const client = {
    from(table: string) {
      return queryTable(table);
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      const now = "2026-11-30T06:00:00.000Z";
      if (fn === "qa_create_uploaded_test_run") {
        const idemp = String(args.p_idempotency_key);
        const fp = String(args.p_fingerprint);
        const existing = state.runs.find(r => r.owner_id === ownerId && r.idempotency_key === idemp);
        if (existing) {
          if (existing.request_fingerprint !== fp) {
            return { data: null, error: { code: "PT409", message: "IDEMPOTENCY_CONFLICT" } };
          }
          const existingCases = state.cases.filter(c => c.run_id === existing.run_id);
          return { data: { run: existing, cases: existingCases, replay: true }, error: null };
        }

        const fileName = String(args.p_file_name);
        const fileSha = String(args.p_sha256);
        const items = args.p_cases as Array<Record<string, unknown>>;
        let csvSrc = state.csvSources.find(
          s => s.owner_id === ownerId && s.sha256 === fileSha && s.file_name === fileName,
        );
        if (!csvSrc) {
          csvSrc = {
            source_id: nextUuid(),
            owner_id: ownerId,
            file_name: fileName,
            sha256: fileSha,
            size_bytes: Number(args.p_size_bytes),
            raw_csv: String(args.p_raw_csv),
            row_count: items.length,
            document_status: "draft",
            created_at: now,
          };
          state.csvSources.push(csvSrc);
        }

        const run: StoredRun = {
          run_id: nextUuid(),
          owner_id: ownerId,
          source_kind: "uploaded_csv",
          csv_source_id: csvSrc.source_id,
          job_id: null,
          execution_id: null,
          deliverable_id: null,
          version_id: null,
          version_number: 1,
          file_name: fileName,
          file_sha256: fileSha,
          mode: "limited_functional_fixture",
          environment: "synthetic_fixture",
          status: "created",
          idempotency_key: idemp,
          request_fingerprint: fp,
          note: String(args.p_note ?? ""),
          total_cases: items.length,
          passed_cases: 0,
          failed_cases: 0,
          blocked_cases: 0,
          skipped_cases: 0,
          started_at: null,
          finished_at: null,
          created_at: now,
          updated_at: now,
        };
        state.runs.push(run);
        const createdCases: StoredCase[] = items.map((item, idx) => ({
          run_case_id: nextUuid(),
          run_id: run.run_id,
          owner_id: ownerId,
          case_index: idx,
          case_key: String(item.caseKey),
          case_title: String(item.caseTitle ?? ""),
          reference_expected: String(item.referenceExpected ?? ""),
          scenario_id: item.scenarioId ? String(item.scenarioId) : null,
          scenario_title: String(item.scenarioTitle ?? ""),
          skip_requested: Boolean(item.skipRequested),
          status: "pending",
          expected_text: String(item.referenceExpected ?? ""),
          actual_text: "",
          evidence_summary: "",
          block_reason: "",
          action_plan: (item.actionPlan as StructuredFixturePlan | null | undefined) ?? null,
          translation_reason: String(item.translationReason ?? ""),
          duration_ms: null,
          started_at: null,
          finished_at: null,
        }));
        state.cases.push(...createdCases);
        return { data: { run, cases: createdCases, replay: false }, error: null };
      }

      if (fn === "qa_create_test_run") {
        const idemp = String(args.p_idempotency_key);
        const fp = String(args.p_fingerprint);
        const existing = state.runs.find(r => r.owner_id === ownerId && r.idempotency_key === idemp);
        if (existing) {
          if (existing.request_fingerprint !== fp) {
            return { data: null, error: { code: "PT409", message: "IDEMPOTENCY_CONFLICT" } };
          }
          const existingCases = state.cases.filter(c => c.run_id === existing.run_id);
          return { data: { run: existing, cases: existingCases, replay: true }, error: null };
        }
        const items = args.p_cases as Array<Record<string, unknown>>;
        const run: StoredRun = {
          run_id: nextUuid(),
          owner_id: ownerId,
          source_kind: "job_version",
          csv_source_id: null,
          job_id: String(args.p_job),
          execution_id: EXEC_ID,
          deliverable_id: String(args.p_deliverable),
          version_id: String(args.p_version),
          version_number: 1,
          file_name: "cases.csv",
          file_sha256: syntheticCsvSha,
          mode: "limited_functional_fixture",
          environment: "synthetic_fixture",
          status: "created",
          idempotency_key: idemp,
          request_fingerprint: fp,
          note: String(args.p_note ?? ""),
          total_cases: items.length,
          passed_cases: 0,
          failed_cases: 0,
          blocked_cases: 0,
          skipped_cases: 0,
          started_at: null,
          finished_at: null,
          created_at: now,
          updated_at: now,
        };
        state.runs.push(run);
        const createdCases: StoredCase[] = items.map((item, idx) => ({
          run_case_id: nextUuid(),
          run_id: run.run_id,
          owner_id: ownerId,
          case_index: idx,
          case_key: String(item.caseKey),
          case_title: String(item.caseTitle ?? ""),
          reference_expected: String(item.referenceExpected ?? ""),
          scenario_id: item.scenarioId ? String(item.scenarioId) : null,
          scenario_title: String(item.scenarioTitle ?? ""),
          skip_requested: Boolean(item.skipRequested),
          status: "pending",
          expected_text: String(item.referenceExpected ?? ""),
          actual_text: "",
          evidence_summary: "",
          block_reason: "",
          action_plan: (item.actionPlan as StructuredFixturePlan | null | undefined) ?? null,
          translation_reason: String(item.translationReason ?? ""),
          duration_ms: null,
          started_at: null,
          finished_at: null,
        }));
        state.cases.push(...createdCases);
        return { data: { run, cases: createdCases, replay: false }, error: null };
      }

      if (fn === "qa_execute_testing_run") {
        const runId = String(args.p_run);
        const run = state.runs.find(r => r.run_id === runId && r.owner_id === ownerId);
        if (!run) {
          return { data: null, error: { code: "PT404", message: "TEST_RUN_NOT_FOUND" } };
        }
        const attachCases = () => state.cases
          .filter(c => c.run_id === run.run_id)
          .map(c => ({
            ...c,
            bug_draft_id: state.bugLinks.find(l => l.run_case_id === c.run_case_id)?.bug_draft_id ?? null,
          }));
        const attachDrafts = () => {
          const ids = new Set(state.bugLinks.filter(l => l.run_id === run.run_id).map(l => l.bug_draft_id));
          return state.bugDrafts.filter(d => d.owner_id === ownerId && ids.has(d.bug_draft_id));
        };
        if (run.status === "completed") {
          return { data: { run, cases: attachCases(), bugDrafts: attachDrafts(), replay: true }, error: null };
        }
        let passed = 0;
        let failed = 0;
        let blocked = 0;
        let skipped = 0;
        const runCases = state.cases.filter(c => c.run_id === run.run_id);
        for (const c of runCases) {
          if (c.skip_requested) {
            c.status = "skipped";
            c.actual_text = "Dilewati oleh pemilik sebelum eksekusi.";
            c.duration_ms = 0;
            skipped++;
          } else if (!c.scenario_id) {
            c.status = "blocked";
            c.block_reason = c.translation_reason || "Belum dipetakan ke skenario fungsional pradefinisi.";
            c.duration_ms = 0;
            blocked++;
          } else if (c.scenario_id === "fixture_structured_steps") {
            const res = executeStructuredFixturePlan(c.action_plan, false, c.reference_expected, c.translation_reason);
            c.status = res.status;
            c.expected_text = res.expected;
            c.actual_text = res.actual;
            c.evidence_summary = res.evidenceSummary;
            c.block_reason = res.blockReason;
            c.duration_ms = res.durationMs;
            if (res.status === "passed") passed++;
            else if (res.status === "failed") {
              failed++;
              if (c.evidence_summary.trim()) {
                const fp = createHash("sha256")
                  .update(`${run.environment}|${c.scenario_id}|${c.case_key}|${c.expected_text}|${c.actual_text}`)
                  .digest("hex");
                let draft = state.bugDrafts.find(d => d.owner_id === ownerId && d.fingerprint === fp);
                if (!draft) {
                  draft = {
                    bug_draft_id: nextUuid(),
                    owner_id: ownerId,
                    fingerprint: fp,
                    status: "draft",
                    environment: run.environment,
                    case_key: c.case_key,
                    scenario_id: c.scenario_id,
                    title: `[Draft] Kegagalan ${c.case_key}: ${c.case_title}`,
                    expected_text: c.expected_text,
                    actual_text: c.actual_text,
                    evidence_summary: c.evidence_summary,
                    first_run_id: run.run_id,
                    latest_run_id: run.run_id,
                    occurrence_count: 1,
                    created_at: now,
                    updated_at: now,
                  };
                  state.bugDrafts.push(draft);
                } else {
                  draft.occurrence_count += 1;
                  draft.latest_run_id = run.run_id;
                  draft.updated_at = now;
                }
                state.bugLinks.push({
                  bug_draft_id: draft.bug_draft_id,
                  run_id: run.run_id,
                  run_case_id: c.run_case_id,
                  owner_id: ownerId,
                  linked_at: now,
                });
              }
            } else {
              blocked++;
            }
          } else {
            const res = executeApprovedScenario(c.scenario_id, false, c.reference_expected);
            c.status = res.status;
            c.expected_text = res.expected;
            c.actual_text = res.actual;
            c.block_reason = res.blockReason;
            c.duration_ms = res.durationMs;
            c.evidence_summary = res.status === "failed"
              ? `assertion[${c.scenario_id}]: expected="${res.expected}", observed="${res.actual}"`
              : `assertion[${c.scenario_id}]: status=${res.status}`;
            if (res.status === "passed") passed++;
            else if (res.status === "failed") {
              failed++;
              if (c.evidence_summary.trim()) {
                const fp = createHash("sha256")
                  .update(`${run.environment}|${c.scenario_id}|${c.case_key}|${c.expected_text}|${c.actual_text}`)
                  .digest("hex");
                let draft = state.bugDrafts.find(d => d.owner_id === ownerId && d.fingerprint === fp);
                if (!draft) {
                  draft = {
                    bug_draft_id: nextUuid(),
                    owner_id: ownerId,
                    fingerprint: fp,
                    status: "draft",
                    environment: run.environment,
                    case_key: c.case_key,
                    scenario_id: c.scenario_id,
                    title: `[Draft] Kegagalan ${c.case_key}: ${c.case_title}`,
                    expected_text: c.expected_text,
                    actual_text: c.actual_text,
                    evidence_summary: c.evidence_summary,
                    first_run_id: run.run_id,
                    latest_run_id: run.run_id,
                    occurrence_count: 1,
                    created_at: now,
                    updated_at: now,
                  };
                  state.bugDrafts.push(draft);
                } else {
                  draft.occurrence_count += 1;
                  draft.latest_run_id = run.run_id;
                  draft.updated_at = now;
                }
                state.bugLinks.push({
                  bug_draft_id: draft.bug_draft_id,
                  run_id: run.run_id,
                  run_case_id: c.run_case_id,
                  owner_id: ownerId,
                  linked_at: now,
                });
              }
            } else {
              blocked++;
            }
          }
          c.started_at = now;
          c.finished_at = now;
        }
        run.status = "completed";
        run.passed_cases = passed;
        run.failed_cases = failed;
        run.blocked_cases = blocked;
        run.skipped_cases = skipped;
        run.started_at = now;
        run.finished_at = now;
        run.updated_at = now;
        return { data: { run, cases: attachCases(), bugDrafts: attachDrafts(), replay: false }, error: null };
      }

      throw new Error(`Unexpected RPC: ${fn}`);
    },
  };

  return { client: client as unknown as SupabaseClient, state };
}

const dummyConfig = {} as AppConfig;
const fakeLoader: VersionBytesLoader = async () => ({
  deliverableId: DELIV_ID,
  versionId: VER_ID,
  versionNumber: 1,
  kind: "test_case",
  fileName: "cases.csv",
  sizeBytes: syntheticCsvBytes.byteLength,
  sha256: syntheticCsvSha,
  bytes: syntheticCsvBytes,
});

function buildMultipartRequest(
  url: string,
  fileName: string,
  csvText: string,
  extraFields: Record<string, string> = {},
): Request {
  const form = new FormData();
  form.set("file", new File([csvText], fileName, { type: "text/csv" }));
  for (const [k, v] of Object.entries(extraFields)) {
    form.set(k, v);
  }
  return new Request(url, {
    method: "POST",
    body: form,
  });
}

test("Testing menu synthetic lifecycle: upload & run, idempotency, deduplicated bug drafts, export, and cross-account isolation", async () => {
  const ownerA = makeFakeSupabase("owner-a");
  const ownerB = makeFakeSupabase("owner-b", ownerA.state);

  // 1. Catalog lists registered environments, approved scenarios, and existing test_case versions.
  const catalog = await getTestingCatalog(ownerA.client);
  assert.equal(catalog.environments.length, 1);
  assert.equal(catalog.environments[0].environmentId, "synthetic_fixture");
  assert.equal(catalog.environments[0].isRealTarget, false);
  assert.equal(catalog.scenarios.length, 5);
  assert.equal(catalog.existingSources.length, 1);
  assert.equal(catalog.existingSources[0].versionId, VER_ID);
  assert.equal(catalog.existingSources[0].targetUrl, "https://staging.example.invalid");

  // 2. Preview multipart CSV (non-mutative).
  const previewReq = buildMultipartRequest("https://app.example.invalid/api/v1/testing/preview", "upload.csv", syntheticCsv);
  const preview = await previewTestingCsv(previewReq, ownerA.client, dummyConfig, "owner-a", fakeLoader);
  assert.equal(preview.valid, true);
  assert.equal(preview.mappedCount, 2);
  assert.equal(preview.blockedCount, 2);
  assert.equal(ownerA.state.runs.length, 0);

  // 3. Single-click "Unggah & jalankan" (multipart) persists CSV, creates run, executes immediately, and auto-creates 1 bug draft.
  const selectedCases = JSON.stringify([
    { caseKey: "FX-REQ-001", scenarioId: "fixture_request_draft_validation" },
    { caseKey: "FX-FAIL-001", scenarioId: "fixture_empty_cart_assertion_sample" },
    { caseKey: "TC-UNMAPPED-001", scenarioId: null },
    { caseKey: "TC-SKIP-001", skip: true },
  ]);
  const uploadRunReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "upload.csv",
    syntheticCsv,
    { note: "Sesi unggah pertama", selectedCases },
  );
  const firstResult = await createAndRunTestingSession(uploadRunReq, ownerA.client, dummyConfig, "owner-a", IDEMP_UPLOAD_1, fakeLoader);
  assert.equal(firstResult.status, 201);
  assert.equal(firstResult.payload.replay, false);
  assert.equal(firstResult.payload.run.sourceKind, "uploaded_csv");
  assert.equal(firstResult.payload.run.status, "completed");
  assert.equal(firstResult.payload.run.counts.passed, 1);
  assert.equal(firstResult.payload.run.counts.failed, 1);
  assert.equal(firstResult.payload.run.counts.blocked, 1);
  assert.equal(firstResult.payload.run.counts.skipped, 1);
  assert.equal(firstResult.payload.run.bugDrafts?.length, 1);
  assert.equal(ownerA.state.bugDrafts.length, 1);

  const failedCase = firstResult.payload.run.cases?.find(c => c.caseKey === "FX-FAIL-001");
  assert.ok(failedCase?.bugDraftId);
  assert.ok(failedCase?.evidenceSummary.length);

  // 4. Idempotent retry with same Idempotency-Key & payload returns replay: true without duplicating run or bug draft.
  const retryReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "upload.csv",
    syntheticCsv,
    { note: "Sesi unggah pertama", selectedCases },
  );
  const replayResult = await createAndRunTestingSession(retryReq, ownerA.client, dummyConfig, "owner-a", IDEMP_UPLOAD_1, fakeLoader);
  assert.equal(replayResult.status, 200);
  assert.equal(replayResult.payload.replay, true);
  assert.equal(replayResult.payload.run.runId, firstResult.payload.run.runId);
  assert.equal(ownerA.state.runs.length, 1);
  assert.equal(ownerA.state.bugDrafts.length, 1);
  assert.equal(ownerA.state.bugDrafts[0].occurrence_count, 1);

  // 5. Same Idempotency-Key with different payload returns 409 IDEMPOTENCY_CONFLICT.
  const conflictReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "upload.csv",
    syntheticCsv,
    { note: "Catatan berbeda", selectedCases },
  );
  await assert.rejects(
    () => createAndRunTestingSession(conflictReq, ownerA.client, dummyConfig, "owner-a", IDEMP_UPLOAD_1, fakeLoader),
    (err: unknown) => err instanceof Fault && err.status === 409 && err.code === "IDEMPOTENCY_CONFLICT",
  );

  // 6. Invalid CSV upload returns 422 INVALID_CSV_STRUCTURE.
  const badCsvReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "bad.csv",
    "Test Case ID,Title\n,Kosong\n",
  );
  await assert.rejects(
    () => createAndRunTestingSession(badCsvReq, ownerA.client, dummyConfig, "owner-a", IDEMP_UPLOAD_2, fakeLoader),
    (err: unknown) => err instanceof Fault && err.status === 422 && err.code === "INVALID_CSV_STRUCTURE",
  );

  // 7. Second run from existing job_version with the same failing case links to existing Bug Report draft (deduplicated!).
  const jobVerReq = new Request("https://app.example.invalid/api/v1/testing/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sourceKind: "job_version",
      jobId: JOB_ID,
      deliverableId: DELIV_ID,
      versionId: VER_ID,
      note: "Dari versi job lama",
      selectedCases: [
        { caseKey: "FX-REQ-001", scenarioId: "fixture_request_draft_validation" },
        { caseKey: "FX-FAIL-001", scenarioId: "fixture_empty_cart_assertion_sample" },
      ],
    }),
  });
  const secondResult = await createAndRunTestingSession(jobVerReq, ownerA.client, dummyConfig, "owner-a", IDEMP_JOB_VER, fakeLoader);
  assert.equal(secondResult.status, 201);
  assert.equal(secondResult.payload.replay, false);
  assert.equal(secondResult.payload.run.sourceKind, "job_version");
  assert.equal(secondResult.payload.run.jobId, JOB_ID);
  assert.equal(secondResult.payload.run.versionId, VER_ID);
  assert.equal(ownerA.state.bugDrafts.length, 1);

  const { bugDrafts } = await listBugReportDrafts(ownerA.client);
  assert.equal(bugDrafts.length, 1);
  assert.equal(bugDrafts[0].occurrenceCount, 2);
  assert.equal(bugDrafts[0].status, "draft");

  const { bugDraft } = await getBugReportDraft(ownerA.client, bugDrafts[0].bugDraftId);
  assert.equal(bugDraft.occurrenceCount, 2);
  assert.equal(bugDraft.linkedRunIds?.length, 2);

  // 8. Export result CSV (formula-safe) and download immutable source CSV.
  const exportRes = await exportTestingRunCsv(ownerA.client, dummyConfig, "owner-a", firstResult.payload.run.runId, fakeLoader);
  assert.equal(exportRes.status, 200);
  assert.match(exportRes.headers.get("content-disposition") ?? "", /attachment; filename="upload_tested_/);
  const exportedText = await exportRes.text();
  assert.match(exportedText, /'=CMD\|/);
  assert.match(exportedText, /Execution Status,Scenario ID,Actual Result/);

  const sourceRes = await downloadTestingRunSourceCsv(ownerA.client, dummyConfig, "owner-a", firstResult.payload.run.runId, fakeLoader);
  assert.equal(sourceRes.status, 200);
  assert.equal(await sourceRes.text(), syntheticCsv);

  // 9. List runs & get run detail for owner A.
  const runsA = await listTestingRuns(ownerA.client);
  assert.equal(runsA.runs.length, 2);
  const { run: runDetail } = await getTestingRun(ownerA.client, firstResult.payload.run.runId);
  assert.equal(runDetail.cases?.length, 4);

  // 10. Cross-account isolation: owner B gets empty lists and 404 on owner A's run and bug draft.
  assert.equal((await listTestingRuns(ownerB.client)).runs.length, 0);
  assert.equal((await listBugReportDrafts(ownerB.client)).bugDrafts.length, 0);
  await assert.rejects(
    () => getTestingRun(ownerB.client, firstResult.payload.run.runId),
    (err: unknown) => err instanceof Fault && err.status === 404 && err.code === "TEST_RUN_NOT_FOUND",
  );
  await assert.rejects(
    () => getBugReportDraft(ownerB.client, bugDrafts[0].bugDraftId),
    (err: unknown) => err instanceof Fault && err.status === 404 && err.code === "BUG_DRAFT_NOT_FOUND",
  );
});

test("Testing menu structured CSV translator E2E: one-click uploaded_csv & job_version without legacy FX-* IDs", async () => {
  const structuredCsv = [
    "Test Case ID,Module,Title,Steps,Expected Result",
    'WEB-NAV-001,Pricing,"Buka halaman harga dari beranda","Buka halaman beranda lalu klik menu Harga","Halaman harga terbuka dan menampilkan judul ""Harga & Paket Fixture"""',
    'WEB-CART-002,Cart,Pesan keranjang kosong sesuai copy,"Buka halaman /cart","Menampilkan teks Keranjang belanja kosong"',
    'UNITY-001,Unity WebGL,Login di build Unity WebGL,"Buka Unity WebGL build dan tekan tombol Play","Menampilkan scene Lobby"',
    'AMB-001,General,Cek halaman utama,"Buka halaman /","Berfungsi dengan baik"',
  ].join("\n") + "\n";
  const structuredBytes = Buffer.from(structuredCsv, "utf8");
  const structuredSha = createHash("sha256").update(structuredBytes).digest("hex");
  const structuredLoader: VersionBytesLoader = async () => ({
    deliverableId: DELIV_ID,
    versionId: VER_ID,
    versionNumber: 2,
    kind: "test_case",
    fileName: "structured-cases.csv",
    sizeBytes: structuredBytes.byteLength,
    sha256: structuredSha,
    bytes: structuredBytes,
  });

  const owner = makeFakeSupabase("owner-structured");
  const idempUpload = "33333333-3333-4333-8333-333333333301";
  const idempJobVer = "33333333-3333-4333-8333-333333333302";

  // 1. Preview exposes translatedCount, hasRunnableCases, and per-case translation metadata.
  const previewReq = buildMultipartRequest("https://app.example.invalid/api/v1/testing/preview", "structured.csv", structuredCsv);
  const preview = await previewTestingCsv(previewReq, owner.client, dummyConfig, "owner-structured", structuredLoader);
  assert.equal(preview.valid, true);
  assert.equal(preview.hasRunnableCases, true);
  assert.equal(preview.mappedCount, 2);
  assert.equal(preview.translatedCount, 2);
  assert.equal(preview.blockedCount, 2);
  assert.equal(preview.cases.find(c => c.caseKey === "WEB-NAV-001")?.translationStatus, "translated");
  assert.equal(preview.cases.find(c => c.caseKey === "WEB-CART-002")?.translationStatus, "translated");
  assert.equal(preview.cases.find(c => c.caseKey === "UNITY-001")?.translationStatus, "blocked");
  assert.match(preview.cases.find(c => c.caseKey === "UNITY-001")?.blockReason ?? "", /Unity|WebGL/i);
  assert.equal(preview.cases.find(c => c.caseKey === "AMB-001")?.translationStatus, "blocked");

  // 2. One-click upload & run WITHOUT selectedCases runs translated steps and blocks unsupported rows.
  const uploadReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "structured.csv",
    structuredCsv,
    { note: "Satu klik tanpa legacy ID" },
  );
  const run1 = await createAndRunTestingSession(uploadReq, owner.client, dummyConfig, "owner-structured", idempUpload, structuredLoader);
  assert.equal(run1.status, 201);
  assert.equal(run1.payload.replay, false);
  assert.equal(run1.payload.run.status, "completed");
  assert.equal(run1.payload.run.counts.passed, 1);
  assert.equal(run1.payload.run.counts.failed, 1);
  assert.equal(run1.payload.run.counts.blocked, 2);
  assert.equal(run1.payload.run.counts.skipped, 0);
  assert.equal(run1.payload.run.bugDrafts?.length, 1);

  const navCase = run1.payload.run.cases?.find(c => c.caseKey === "WEB-NAV-001");
  const cartCase = run1.payload.run.cases?.find(c => c.caseKey === "WEB-CART-002");
  const unityCase = run1.payload.run.cases?.find(c => c.caseKey === "UNITY-001");
  assert.equal(navCase?.status, "passed");
  assert.equal(navCase?.scenarioId, "fixture_structured_steps");
  assert.equal(cartCase?.status, "failed");
  assert.ok(cartCase?.bugDraftId);
  assert.match(cartCase?.evidenceSummary ?? "", /Keranjang belanja kosong/);
  assert.equal(unityCase?.status, "blocked");
  assert.equal(unityCase?.bugDraftId, null);
  assert.match(unityCase?.blockReason ?? "", /Unity|WebGL/i);

  // 3. Idempotent retry does not duplicate session or bug draft.
  const retryReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "structured.csv",
    structuredCsv,
    { note: "Satu klik tanpa legacy ID" },
  );
  const replay = await createAndRunTestingSession(retryReq, owner.client, dummyConfig, "owner-structured", idempUpload, structuredLoader);
  assert.equal(replay.status, 200);
  assert.equal(replay.payload.replay, true);
  assert.equal(replay.payload.run.runId, run1.payload.run.runId);
  assert.equal(owner.state.runs.length, 1);
  assert.equal(owner.state.bugDrafts.length, 1);

  // 4. Saved job_version run (without selectedCases) reuses translator and deduplicates the Bug Report draft.
  const jobVerReq = new Request("https://app.example.invalid/api/v1/testing/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sourceKind: "job_version",
      jobId: JOB_ID,
      deliverableId: DELIV_ID,
      versionId: VER_ID,
      note: "Jalankan dari versi tersimpan",
    }),
  });
  const run2 = await createAndRunTestingSession(jobVerReq, owner.client, dummyConfig, "owner-structured", idempJobVer, structuredLoader);
  assert.equal(run2.status, 201);
  assert.equal(run2.payload.run.sourceKind, "job_version");
  assert.equal(run2.payload.run.counts.passed, 1);
  assert.equal(run2.payload.run.counts.failed, 1);
  assert.equal(run2.payload.run.counts.blocked, 2);
  assert.equal(owner.state.bugDrafts.length, 1);

  const { bugDrafts } = await listBugReportDrafts(owner.client);
  assert.equal(bugDrafts.length, 1);
  assert.equal(bugDrafts[0].occurrenceCount, 2);
  const { bugDraft } = await getBugReportDraft(owner.client, bugDrafts[0].bugDraftId);
  assert.equal(bugDraft.linkedRunIds?.length, 2);

  // 5. Exported tested copy has actual results + evidence + Bug Draft ID, while source CSV remains untouched.
  const exportRes = await exportTestingRunCsv(owner.client, dummyConfig, "owner-structured", run1.payload.run.runId, structuredLoader);
  assert.equal(exportRes.status, 200);
  assert.match(exportRes.headers.get("content-disposition") ?? "", /attachment; filename="structured_tested_/);
  const exportedText = await exportRes.text();
  assert.match(exportedText, /WEB-NAV-001/);
  assert.match(exportedText, /fixture_structured_steps/);
  assert.match(exportedText, /Keranjang belanja kosong/);
  assert.ok(cartCase?.bugDraftId && exportedText.includes(cartCase.bugDraftId));

  const sourceRes = await downloadTestingRunSourceCsv(owner.client, dummyConfig, "owner-structured", run1.payload.run.runId, structuredLoader);
  assert.equal(sourceRes.status, 200);
  assert.equal(await sourceRes.text(), structuredCsv);
});
