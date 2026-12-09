import { test } from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { WORKBOOK_COLUMNS } from "../src/server/testing-workbook-model";
import { downloadUploadedTestingWorkbook, downloadTestingRunXlsx, exportTestingRunXlsx } from "../src/server/testing-xlsx-export";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  checkTestingEnvironmentConnection,
  createAndRunTestingSession,
  createTestingEnvironment,
  deleteTestingEnvironment,
  downloadTestingRunSourceCsv,
  exportTestingRunCsv,
  getBugReportDraft,
  getTestingCatalog,
  getTestingRun,
  listBugReportDrafts,
  listTestingEnvironments,
  listTestingRuns,
  previewTestingCsv,
  selectTestingEnvironment,
  updateTestingEnvironment,
} from "../src/server/testing";
import { executeApprovedScenario } from "../src/server/test-scenarios";
import type {
  StagingPageFetcher,
} from "../src/server/testing-staging";
import { executeStructuredFixturePlan } from "../src/server/testing-translator";
import type {
  EnvironmentConnectionStatus,
  StagingReadonlyPlan,
  StructuredFixturePlan,
} from "../src/contracts/testing";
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

type StoredEnvironment = {
  environment_id: string;
  owner_id: string;
  name: string;
  base_url: string;
  origin_url: string;
  entry_path: string;
  entry_marker: string;
  routes_json: Record<string, string>;
  is_default: boolean;
  last_check_status: EnvironmentConnectionStatus;
  last_check_message: string;
  last_checked_title: string;
  last_checked_at: string | null;
  idempotency_key: string;
  request_fingerprint: string;
  created_at: string;
  updated_at: string;
};

type StoredStagingLease = {
  run_id: string;
  owner_id: string;
  token_hash: string;
  expires_at: string;
};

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
  source_kind: "job_version" | "uploaded_csv" | "uploaded_xlsx";
  csv_source_id: string | null;
  test_environment_id: string | null;
  environment_name: string;
  environment_base_url: string;
  job_id: string | null;
  execution_id: string | null;
  deliverable_id: string | null;
  version_id: string | null;
  version_number: number;
  file_name: string;
  file_sha256: string;
  mode: "limited_functional_fixture" | "registered_staging_readonly";
  environment: "synthetic_fixture" | "registered_staging";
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
  action_plan: StructuredFixturePlan | StagingReadonlyPlan | null;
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
  environment: "synthetic_fixture" | "registered_staging";
  test_environment_id: string | null;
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
  environments: StoredEnvironment[];
  checkEvents: Array<{ owner_id: string; created_at: string }>;
  stagingLeases: StoredStagingLease[];
  csvSources: StoredCsvSource[];
  workbooks: Map<string, Uint8Array>;
  runs: StoredRun[];
  cases: StoredCase[];
  bugDrafts: StoredBugDraft[];
  bugLinks: StoredBugLink[];
  seq: { n: number };
};

function makeFakeSupabase(ownerId: string, shared?: FakeState) {
  const state: FakeState = shared ?? {
    environments: [],
    checkEvents: [],
    stagingLeases: [],
    csvSources: [],
    workbooks: new Map(),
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
    qa_test_environments: new Set(["environment_id", "owner_id", "name", "base_url", "origin_url", "entry_path", "entry_marker", "routes_json", "is_default", "last_check_status", "last_check_message", "last_checked_title", "last_checked_at", "idempotency_key", "request_fingerprint", "created_at", "updated_at"]),
    qa_test_runs: new Set(["run_id", "owner_id", "source_kind", "csv_source_id", "test_environment_id", "environment_name", "environment_base_url", "job_id", "execution_id", "deliverable_id", "version_id", "version_number", "file_name", "file_sha256", "mode", "environment", "status", "execution_attempt_id", "delivery_status", "summary_text", "last_error", "version", "note", "total_cases", "passed_cases", "failed_cases", "blocked_cases", "skipped_cases", "started_at", "finished_at", "created_at", "updated_at"]),
    qa_test_run_cases: new Set(["run_case_id", "run_id", "owner_id", "case_index", "case_key", "case_title", "reference_expected", "scenario_id", "scenario_title", "skip_requested", "status", "expected_text", "actual_text", "evidence_summary", "evidence_url", "error_message", "block_reason", "action_plan", "translation_reason", "duration_ms", "started_at", "finished_at"]),
    qa_testing_csv_sources: new Set(["source_id", "owner_id", "file_name", "size_bytes", "sha256", "row_count", "raw_csv", "document_status", "created_at"]),
    qa_bug_report_drafts: new Set(["bug_draft_id", "owner_id", "fingerprint", "status", "environment", "test_environment_id", "case_key", "scenario_id", "title", "expected_text", "actual_text", "evidence_summary", "first_run_id", "latest_run_id", "occurrence_count", "created_at", "updated_at"]),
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
      if (table === "qa_test_environments") {
        rows = state.environments.filter(e => e.owner_id === ownerId).map(e => ({ ...e }));
      } else if (table === "qa_test_runs") {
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

  function linkDraft(
    run: StoredRun,
    c: StoredCase,
    now: string,
  ) {
    if (!c.scenario_id || !c.evidence_summary.trim()) return;
    const envScope = run.test_environment_id
      ? `${run.environment}:${run.test_environment_id}`
      : run.environment;
    const fp = createHash("sha256")
      .update(`${envScope}|${c.scenario_id}|${c.case_key}|${c.expected_text}|${c.actual_text}`)
      .digest("hex");
    let draft = state.bugDrafts.find(d => d.owner_id === ownerId && d.fingerprint === fp);
    if (!draft) {
      draft = {
        bug_draft_id: nextUuid(),
        owner_id: ownerId,
        fingerprint: fp,
        status: "draft",
        environment: run.environment,
        test_environment_id: run.test_environment_id,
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
      draft.latest_run_id = run.run_id;
      draft.updated_at = now;
    }
    if (!state.bugLinks.some(l => l.run_case_id === c.run_case_id)) {
      state.bugLinks.push({
        bug_draft_id: draft.bug_draft_id,
        run_id: run.run_id,
        run_case_id: c.run_case_id,
        owner_id: ownerId,
        linked_at: now,
      });
      draft.occurrence_count = state.bugLinks.filter(l => l.bug_draft_id === draft!.bug_draft_id).length;
    }
  }

  const client = {
    storage: {
      from(bucket: string) {
        assert.equal(bucket, "qa-testing-workbooks");
        return {
          async upload(path: string, bytes: Uint8Array, options: { upsert: boolean }) {
            assert.equal(options.upsert, false);
            assert.ok(path.startsWith(`${ownerId}/`));
            if (state.workbooks.has(path)) return { data: null, error: { statusCode: "409" } };
            state.workbooks.set(path, bytes);
            return { data: { path }, error: null };
          },
          async download(path: string) {
            const bytes = path.startsWith(`${ownerId}/`) ? state.workbooks.get(path) : undefined;
            return bytes
              ? { data: new Blob([new Uint8Array(bytes)]), error: null }
              : { data: null, error: { statusCode: "404" } };
          },
        };
      },
    },
    from(table: string) {
      return queryTable(table);
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      const now = "2026-11-30T06:00:00.000Z";

      if (fn === "qa_create_test_environment") {
        const idemp = String(args.p_idempotency_key);
        const fp = String(args.p_fingerprint);
        const existing = state.environments.find(e => e.owner_id === ownerId && e.idempotency_key === idemp);
        if (existing) {
          if (existing.request_fingerprint !== fp) {
            return { data: null, error: { code: "PT409", message: "IDEMPOTENCY_CONFLICT" } };
          }
          return { data: { environment: existing, replay: true }, error: null };
        }
        const name = String(args.p_name).trim();
        const baseUrl = String(args.p_base_url);
        const originUrl = String(args.p_origin_url).toLowerCase();
        const setDefault = Boolean(args.p_set_default ?? true);
        if (state.environments.some(e => e.owner_id === ownerId && (e.name.toLowerCase() === name.toLowerCase() || e.base_url === baseUrl))) {
          return { data: null, error: { code: "PT409", message: "ENVIRONMENT_CONFLICT" } };
        }
        if (setDefault) {
          for (const e of state.environments) {
            if (e.owner_id === ownerId) e.is_default = false;
          }
        }
        const env: StoredEnvironment = {
          environment_id: nextUuid(),
          owner_id: ownerId,
          name,
          base_url: baseUrl,
          origin_url: originUrl,
          entry_path: String(args.p_entry_path ?? "/"),
          entry_marker: String(args.p_entry_marker ?? ""),
          routes_json: {
            ...((args.p_routes_json as Record<string, string> | undefined) ?? {}),
            home: String(args.p_entry_path ?? "/"),
          },
          is_default: setDefault,
          last_check_status: "unchecked",
          last_check_message: "",
          last_checked_title: "",
          last_checked_at: null,
          idempotency_key: idemp,
          request_fingerprint: fp,
          created_at: now,
          updated_at: now,
        };
        state.environments.push(env);
        return { data: { environment: env, replay: false }, error: null };
      }

      if (fn === "qa_select_test_environment") {
        const envId = String(args.p_environment_id).trim();
        if (envId === "synthetic_fixture") {
          for (const e of state.environments) {
            if (e.owner_id === ownerId) e.is_default = false;
          }
          return { data: { selectedEnvironmentId: "synthetic_fixture" }, error: null };
        }
        const target = state.environments.find(e => e.owner_id === ownerId && e.environment_id === envId);
        if (!target) {
          return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
        }
        for (const e of state.environments) {
          if (e.owner_id === ownerId) e.is_default = e.environment_id === envId;
        }
        return { data: { selectedEnvironmentId: target.environment_id, environment: target }, error: null };
      }

      if (fn === "qa_record_environment_check") {
        const envId = String(args.p_environment_id);
        const target = state.environments.find(e => e.owner_id === ownerId && e.environment_id === envId);
        if (!target) {
          return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
        }
        target.last_check_status = String(args.p_status) as EnvironmentConnectionStatus;
        target.last_check_message = String(args.p_message ?? "");
        target.last_checked_title = String(args.p_title ?? "");
        target.last_checked_at = now;
        target.updated_at = now;
        return { data: { ...target }, error: null };
      }

      if (fn === "qa_update_test_environment") {
        const envId = String(args.p_environment_id);
        const target = state.environments.find(e => e.owner_id === ownerId && e.environment_id === envId);
        if (!target) {
          return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
        }
        const name = args.p_name === null || args.p_name === undefined ? target.name : String(args.p_name).trim();
        const baseUrl = args.p_base_url === null || args.p_base_url === undefined ? target.base_url : String(args.p_base_url);
        const originUrl = args.p_origin_url === null || args.p_origin_url === undefined
          ? target.origin_url
          : String(args.p_origin_url).toLowerCase();
        if (state.environments.some(e => e.owner_id === ownerId && e.environment_id !== envId && (e.name.toLowerCase() === name.toLowerCase() || e.base_url === baseUrl))) {
          return { data: null, error: { code: "PT409", message: "ENVIRONMENT_CONFLICT" } };
        }
        const entryPath = args.p_entry_path === null || args.p_entry_path === undefined
          ? target.entry_path
          : String(args.p_entry_path);
        const entryMarker = args.p_entry_marker === null || args.p_entry_marker === undefined
          ? target.entry_marker
          : String(args.p_entry_marker);
        const routes = args.p_routes_json === null || args.p_routes_json === undefined
          ? target.routes_json
          : (args.p_routes_json as Record<string, string>);
        Object.assign(target, {
          name,
          base_url: baseUrl,
          origin_url: originUrl,
          entry_path: entryPath,
          entry_marker: entryMarker,
          routes_json: { ...routes, home: entryPath },
          last_check_status: "unchecked",
          last_check_message: "",
          last_checked_title: "",
          last_checked_at: null,
          updated_at: now,
        });
        return { data: { ...target }, error: null };
      }

      if (fn === "qa_delete_test_environment") {
        const envId = String(args.p_environment_id);
        const index = state.environments.findIndex(e => e.owner_id === ownerId && e.environment_id === envId);
        if (index === -1) {
          return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
        }
        const inUse = state.runs.some(r => r.owner_id === ownerId && r.test_environment_id === envId)
          || state.bugDrafts.some(d => d.owner_id === ownerId && d.test_environment_id === envId);
        if (inUse) {
          return { data: null, error: { code: "PT409", message: "ENVIRONMENT_IN_USE" } };
        }
        state.environments.splice(index, 1);
        return { data: { deletedEnvironmentId: envId, selectedEnvironmentId: "synthetic_fixture" }, error: null };
      }

      if (fn === "qa_reserve_environment_check") {
        const envId = String(args.p_environment_id);
        const env = state.environments.find(e => e.owner_id === ownerId && e.environment_id === envId);
        if (!env) {
          return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
        }
        const count = state.checkEvents.filter(e => e.owner_id === ownerId).length;
        if (count >= 10) {
          return { data: null, error: { code: "PT429", message: "RATE_LIMITED" } };
        }
        state.checkEvents.push({ owner_id: ownerId, created_at: now });
        return { data: count + 1, error: null };
      }

      if (fn === "qa_create_uploaded_test_run" || fn === "qa_create_uploaded_xlsx_test_run") {
        const isXlsx = fn === "qa_create_uploaded_xlsx_test_run";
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

        const testEnvId = args.p_test_environment_id ? String(args.p_test_environment_id) : null;
        let envRow: StoredEnvironment | undefined;
        if (testEnvId) {
          envRow = state.environments.find(e => e.owner_id === ownerId && e.environment_id === testEnvId);
          if (!envRow) {
            return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
          }
          for (const e of state.environments) {
            if (e.owner_id === ownerId) e.is_default = e.environment_id === testEnvId;
          }
        } else {
          for (const e of state.environments) {
            if (e.owner_id === ownerId) e.is_default = false;
          }
        }

        const fileName = String(args.p_file_name);
        const fileSha = String(args.p_sha256);
        const items = args.p_cases as Array<Record<string, unknown>>;
        let csvSrc = state.csvSources.find(
          s => s.owner_id === ownerId && s.sha256 === fileSha && s.file_name === fileName,
        );
        if (isXlsx) {
          assert.equal(args.p_raw_csv, undefined);
          assert.ok(state.workbooks.has(`${ownerId}/sources/${fileSha}.xlsx`));
        } else if (!csvSrc) {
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
          source_kind: isXlsx ? "uploaded_xlsx" : "uploaded_csv",
          csv_source_id: isXlsx ? null : csvSrc!.source_id,
          test_environment_id: envRow ? envRow.environment_id : null,
          environment_name: envRow ? envRow.name : "Fixture Sintetis (Proyek)",
          environment_base_url: envRow ? envRow.base_url : "https://fixture.example.invalid",
          job_id: null,
          execution_id: null,
          deliverable_id: null,
          version_id: null,
          version_number: 1,
          file_name: fileName,
          file_sha256: fileSha,
          mode: envRow ? "registered_staging_readonly" : "limited_functional_fixture",
          environment: envRow ? "registered_staging" : "synthetic_fixture",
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
          action_plan: ((item.stagingPlan ?? item.actionPlan) as StructuredFixturePlan | StagingReadonlyPlan | null | undefined) ?? null,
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
        const testEnvId = args.p_test_environment_id ? String(args.p_test_environment_id) : null;
        let envRow: StoredEnvironment | undefined;
        if (testEnvId) {
          envRow = state.environments.find(e => e.owner_id === ownerId && e.environment_id === testEnvId);
          if (!envRow) {
            return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
          }
        }
        const items = args.p_cases as Array<Record<string, unknown>>;
        const run: StoredRun = {
          run_id: nextUuid(),
          owner_id: ownerId,
          source_kind: "job_version",
          csv_source_id: null,
          test_environment_id: envRow ? envRow.environment_id : null,
          environment_name: envRow ? envRow.name : "Fixture Sintetis (Proyek)",
          environment_base_url: envRow ? envRow.base_url : "https://fixture.example.invalid",
          job_id: String(args.p_job),
          execution_id: EXEC_ID,
          deliverable_id: String(args.p_deliverable),
          version_id: String(args.p_version),
          version_number: 1,
          file_name: "cases.csv",
          file_sha256: syntheticCsvSha,
          mode: envRow ? "registered_staging_readonly" : "limited_functional_fixture",
          environment: envRow ? "registered_staging" : "synthetic_fixture",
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
          action_plan: ((item.stagingPlan ?? item.actionPlan) as StructuredFixturePlan | StagingReadonlyPlan | null | undefined) ?? null,
          translation_reason: String(item.translationReason ?? ""),
          duration_ms: null,
          started_at: null,
          finished_at: null,
        }));
        state.cases.push(...createdCases);
        return { data: { run, cases: createdCases, replay: false }, error: null };
      }

      if (fn === "qa_claim_staging_testing_run") {
        const runId = String(args.p_run);
        const tokenHash = String(args.p_runner_token_hash);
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
        if (run.status === "completed" || run.status === "failed") {
          return { data: { run, cases: attachCases(), bugDrafts: attachDrafts(), replay: true, claimed: false }, error: null };
        }
        const envRow = state.environments.find(e => e.owner_id === ownerId && e.environment_id === run.test_environment_id);
        if (!envRow) {
          return { data: null, error: { code: "PT404", message: "ENVIRONMENT_NOT_FOUND" } };
        }
        run.status = "running";
        run.started_at = now;
        run.updated_at = now;
        state.stagingLeases = state.stagingLeases.filter(l => l.run_id !== run.run_id);
        state.stagingLeases.push({
          run_id: run.run_id,
          owner_id: ownerId,
          token_hash: tokenHash,
          expires_at: "2099-01-01T00:00:00.000Z",
        });
        return {
          data: {
            run,
            environment: envRow,
            cases: state.cases.filter(c => c.run_id === run.run_id),
            replay: false,
            claimed: true,
          },
          error: null,
        };
      }

      if (fn === "qa_complete_staging_testing_run") {
        const runId = String(args.p_run);
        const token = String(args.p_runner_token);
        const results = args.p_results as Array<Record<string, unknown>>;
        const run = state.runs.find(r => r.run_id === runId && r.owner_id === ownerId);
        if (!run) {
          return { data: null, error: { code: "PT404", message: "TEST_RUN_NOT_FOUND" } };
        }
        const lease = state.stagingLeases.find(l => l.run_id === run.run_id && l.owner_id === ownerId);
        const computedHash = createHash("sha256").update(token).digest("hex");
        if (!lease || lease.token_hash !== computedHash) {
          return { data: null, error: { code: "PT401", message: "UNAUTHORIZED_RUNNER" } };
        }
        const byKey = new Map(results.map(r => [String(r.caseKey), r]));
        let passed = 0;
        let failed = 0;
        let blocked = 0;
        let skipped = 0;
        for (const c of state.cases.filter(x => x.run_id === run.run_id)) {
          const item = byKey.get(c.case_key);
          if (c.skip_requested) {
            c.status = "skipped";
            c.actual_text = "Dilewati atas pilihan pemilik sebelum eksekusi sesi.";
            c.duration_ms = 0;
            skipped++;
          } else if (!item) {
            c.status = "blocked";
            c.block_reason = c.translation_reason || "Hasil runner tidak tersedia.";
            c.duration_ms = 0;
            blocked++;
          } else {
            c.status = String(item.status) as StoredCase["status"];
            c.expected_text = String(item.expected ?? c.reference_expected);
            c.actual_text = String(item.actual ?? "");
            c.evidence_summary = String(item.evidenceSummary ?? "");
            c.block_reason = c.status === "blocked" ? String(item.blockReason ?? c.translation_reason) : "";
            c.duration_ms = Number(item.durationMs ?? 0);
            if (c.status === "passed") passed++;
            else if (c.status === "failed") {
              failed++;
              if (c.evidence_summary.trim()) linkDraft(run, c, now);
            } else if (c.status === "skipped") skipped++;
            else blocked++;
          }
          c.started_at = now;
          c.finished_at = now;
        }
        state.stagingLeases = state.stagingLeases.filter(l => l.run_id !== run.run_id);
        run.status = "completed";
        run.passed_cases = passed;
        run.failed_cases = failed;
        run.blocked_cases = blocked;
        run.skipped_cases = skipped;
        run.finished_at = now;
        run.updated_at = now;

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
        return { data: { run, cases: attachCases(), bugDrafts: attachDrafts(), replay: false }, error: null };
      }

      if (fn === "qa_execute_testing_run") {
        const runId = String(args.p_run);
        const run = state.runs.find(r => r.run_id === runId && r.owner_id === ownerId);
        if (!run) {
          return { data: null, error: { code: "PT404", message: "TEST_RUN_NOT_FOUND" } };
        }
        if (run.environment !== "synthetic_fixture") {
          return { data: null, error: { code: "PT400", message: "INVALID_REQUEST" } };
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
            const res = executeStructuredFixturePlan(
              c.action_plan as StructuredFixturePlan | null,
              false,
              c.reference_expected,
              c.translation_reason,
            );
            c.status = res.status;
            c.expected_text = res.expected;
            c.actual_text = res.actual;
            c.evidence_summary = res.evidenceSummary;
            c.block_reason = res.blockReason;
            c.duration_ms = res.durationMs;
            if (res.status === "passed") passed++;
            else if (res.status === "failed") {
              failed++;
              if (c.evidence_summary.trim()) linkDraft(run, c, now);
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
              if (c.evidence_summary.trim()) linkDraft(run, c, now);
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

  const catalog = await getTestingCatalog(ownerA.client);
  assert.equal(catalog.selectedEnvironmentId, "synthetic_fixture");
  assert.equal(catalog.environments.length, 1);
  assert.equal(catalog.environments[0].environmentId, "synthetic_fixture");
  assert.equal(catalog.environments[0].isRealTarget, false);
  assert.equal(catalog.scenarios.length, 5);
  assert.equal(catalog.stagingScenarios.length, 3);
  assert.equal(catalog.existingSources.length, 1);
  assert.equal(catalog.existingSources[0].versionId, VER_ID);
  assert.equal(catalog.existingSources[0].targetUrl, "https://staging.example.invalid");

  const previewReq = buildMultipartRequest("https://app.example.invalid/api/v1/testing/preview", "upload.csv", syntheticCsv);
  const preview = await previewTestingCsv(previewReq, ownerA.client, dummyConfig, "owner-a", fakeLoader);
  assert.equal(preview.valid, true);
  assert.equal(preview.mappedCount, 2);
  assert.equal(preview.blockedCount, 2);
  assert.equal(ownerA.state.runs.length, 0);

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

  const badCsvReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "bad.csv",
    "Test Case ID,Title\n,Kosong\n",
  );
  await assert.rejects(
    () => createAndRunTestingSession(badCsvReq, ownerA.client, dummyConfig, "owner-a", IDEMP_UPLOAD_2, fakeLoader),
    (err: unknown) => err instanceof Fault && err.status === 422 && err.code === "INVALID_CSV_STRUCTURE",
  );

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

  const exportRes = await exportTestingRunCsv(ownerA.client, dummyConfig, "owner-a", firstResult.payload.run.runId, fakeLoader);
  assert.equal(exportRes.status, 200);
  assert.match(exportRes.headers.get("content-disposition") ?? "", /attachment; filename="upload_tested_/);
  const exportedText = await exportRes.text();
  assert.match(exportedText, /'=CMD\|/);
  assert.match(exportedText, /Execution Status,Scenario ID,Actual Result/);

  const sourceRes = await downloadTestingRunSourceCsv(ownerA.client, dummyConfig, "owner-a", firstResult.payload.run.runId, fakeLoader);
  assert.equal(sourceRes.status, 200);
  assert.equal(await sourceRes.text(), syntheticCsv);

  const runsA = await listTestingRuns(ownerA.client);
  assert.equal(runsA.runs.length, 2);
  const { run: runDetail } = await getTestingRun(ownerA.client, firstResult.payload.run.runId);
  assert.equal(runDetail.cases?.length, 4);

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

test("Testing menu registered staging E2E: owner-scoped saved environment, saved selection, connection check, mock-fetcher run, connection-fault blocking, deduplicated bug drafts, and cross-owner isolation", async () => {
  const ownerA = makeFakeSupabase("owner-stg-a");
  const ownerB = makeFakeSupabase("owner-stg-b", ownerA.state);

  const stagingCsv = [
    "Case ID,Module,Title,Steps,Expected Result",
    'STG-01,Home,"Halaman awal Unity terbuka","Buka halaman awal","Halaman awal terbuka"',
    'STG-02,Pricing,"Judul halaman pricing sesuai","Buka halaman /pricing","Menampilkan judul ""Unity Plans & Pricing"""',
    'STG-03,Pricing,"Teks paket Enterprise Plus (mismatch)","Buka halaman /pricing","Menampilkan teks ""Enterprise Plus Unlimited"""',
    'STG-04,Cart,"Halaman cart saat gangguan jaringan","Buka halaman /cart","Menampilkan teks ""Your Cart"""',
    'STG-05,WebGL,"Render 3D WebGL","Klik tombol Play di WebGL 3D","Scene 3D tampil"',
  ].join("\n") + "\n";
  const stagingBytes = Buffer.from(stagingCsv, "utf8");
  const stagingSha = createHash("sha256").update(stagingBytes).digest("hex");
  const stagingLoader: VersionBytesLoader = async () => ({
    deliverableId: DELIV_ID,
    versionId: VER_ID,
    versionNumber: 1,
    kind: "test_case",
    fileName: "unity-staging-cases.csv",
    sizeBytes: stagingBytes.byteLength,
    sha256: stagingSha,
    bytes: stagingBytes,
  });

  const fetchCalls: Array<{ origin: string; path: string }> = [];
  const mockFetcher: StagingPageFetcher = async (origin, path) => {
    fetchCalls.push({ origin, path });
    if (path === "/" || path === "/portal") {
      return {
        ok: true,
        statusCode: 200,
        html: "<!doctype html><html><head><title>Unity Staging Portal</title></head><body><h1>Unity QA Entry</h1></body></html>",
        durationMs: 11,
      };
    }
    if (path === "/pricing") {
      return {
        ok: true,
        statusCode: 200,
        html: "<!doctype html><html><head><title>Unity Plans &amp; Pricing</title></head><body><h1>Unity Plans</h1><p>Personal and Pro</p></body></html>",
        durationMs: 15,
      };
    }
    return {
      ok: false,
      reason: "timeout_or_network",
      statusCode: null,
      message: "Target staging tidak dapat dijangkau dalam batas waktu 4 detik.",
      durationMs: 4000,
    };
  };

  // 1. Owner A adds "Unity Staging" environment (idempotent + becomes saved default selection).
  //    Entry path and expected marker are now stored per environment; no Vercel env var is needed.
  const createEnvKey = "44444444-4444-4444-8444-444444444401";
  const unconfiguredRuntime = { fetcher: mockFetcher };
  const createReq = new Request("https://app.example.invalid/api/v1/testing/environments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Unity Staging",
      baseUrl: "https://staging.unity-portal.net/custom-subpath/",
      entryPath: "/portal",
      entryMarker: "Unity",
    }),
  });
  const createdEnv = await createTestingEnvironment(createReq, ownerA.client, createEnvKey, unconfiguredRuntime);
  assert.equal(createdEnv.status, 201);
  assert.equal(createdEnv.payload.replay, false);
  assert.equal(createdEnv.payload.environment.name, "Unity Staging");
  assert.equal(createdEnv.payload.environment.baseUrl, "https://staging.unity-portal.net/custom-subpath");
  assert.equal(createdEnv.payload.environment.originUrl, "https://staging.unity-portal.net");
  assert.equal(createdEnv.payload.environment.entryPath, "/portal");
  assert.equal(createdEnv.payload.environment.entryMarker, "Unity");
  assert.equal(createdEnv.payload.environment.registryMatched, true);
  assert.equal(createdEnv.payload.selectedEnvironmentId, createdEnv.payload.environment.environmentId);

  const envId = createdEnv.payload.environment.environmentId;

  // Replay with same Idempotency-Key returns 200 replay: true.
  const replayCreateReq = new Request("https://app.example.invalid/api/v1/testing/environments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Unity Staging",
      baseUrl: "https://staging.unity-portal.net/custom-subpath/",
      entryPath: "/portal",
      entryMarker: "Unity",
    }),
  });
  const replayedEnv = await createTestingEnvironment(replayCreateReq, ownerA.client, createEnvKey, unconfiguredRuntime);
  assert.equal(replayedEnv.status, 200);
  assert.equal(replayedEnv.payload.replay, true);
  assert.equal(replayedEnv.payload.environment.environmentId, envId);

  // 2. Owner B cannot see, select, or check Owner A's saved environment.
  const envsB = await listTestingEnvironments(ownerB.client, unconfiguredRuntime);
  assert.equal(envsB.environments.length, 1);
  assert.equal(envsB.selectedEnvironmentId, "synthetic_fixture");
  await assert.rejects(
    () => checkTestingEnvironmentConnection(ownerB.client, envId, unconfiguredRuntime),
    (err: unknown) => err instanceof Fault && err.status === 404 && err.code === "ENVIRONMENT_NOT_FOUND",
  );
  await assert.rejects(
    () => updateTestingEnvironment(new Request(`https://app.example.invalid/api/v1/testing/environments/${envId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryPath: "/hijack" }),
    }), ownerB.client, envId, unconfiguredRuntime),
    (err: unknown) => err instanceof Fault && err.status === 404 && err.code === "ENVIRONMENT_NOT_FOUND",
  );
  await assert.rejects(
    () => deleteTestingEnvironment(ownerB.client, envId, unconfiguredRuntime),
    (err: unknown) => err instanceof Fault && err.status === 404 && err.code === "ENVIRONMENT_NOT_FOUND",
  );

  // 3. Without any deployment registry env var, the saved environment is checked directly
  //    using its stored origin and entry path.
  const readyCheck = await checkTestingEnvironmentConnection(ownerA.client, envId, unconfiguredRuntime);
  assert.equal(readyCheck.check.status, "ready");
  assert.equal(readyCheck.check.reachable, true);
  assert.equal(readyCheck.check.registryMatched, true);
  assert.equal(readyCheck.check.checkedPath, "/portal");
  assert.equal(readyCheck.check.pageTitle, "Unity Staging Portal");
  assert.equal(readyCheck.environment.ready, true);
  // Proof the UI subpath "/custom-subpath" was NOT used: only the stored entry path was fetched.
  assert.deepEqual(fetchCalls, [{ origin: "https://staging.unity-portal.net", path: "/portal" }]);
  fetchCalls.length = 0;

  // 3b. PATCH changes path and expected text from the dashboard; the check resets and uses the new path.
  const patchReq = new Request(`https://app.example.invalid/api/v1/testing/environments/${envId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entryPath: "/", entryMarker: "Unity QA Entry" }),
  });
  const patched = await updateTestingEnvironment(patchReq, ownerA.client, envId, unconfiguredRuntime);
  assert.equal(patched.environment.entryPath, "/");
  assert.equal(patched.environment.entryMarker, "Unity QA Entry");
  assert.equal(patched.environment.connectionStatus, "unchecked");
  const homeCheck = await checkTestingEnvironmentConnection(ownerA.client, envId, unconfiguredRuntime);
  assert.equal(homeCheck.check.status, "ready");
  assert.equal(homeCheck.check.checkedPath, "/");
  assert.equal(homeCheck.check.markerExpected, "Unity QA Entry");
  assert.deepEqual(fetchCalls, [{ origin: "https://staging.unity-portal.net", path: "/" }]);
  fetchCalls.length = 0;

  // Restore the entry path used by the run scenarios below.
  const patchBackReq = new Request(`https://app.example.invalid/api/v1/testing/environments/${envId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entryPath: "/portal", entryMarker: "Unity" }),
  });
  await updateTestingEnvironment(patchBackReq, ownerA.client, envId, unconfiguredRuntime);

  const activeRuntime = {
    runnerSecret: "mock-only-staging-runner-credential",
    fetcher: mockFetcher,
  };

  // 5. Preview CSV against Unity Staging maps 4 read-only checks and blocks 1 interactive WebGL case.
  const stgPreviewReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/preview",
    "unity-staging-cases.csv",
    stagingCsv,
    { environmentId: envId },
  );
  const stgPreview = await previewTestingCsv(stgPreviewReq, ownerA.client, dummyConfig, "owner-stg-a", stagingLoader, activeRuntime);
  assert.equal(stgPreview.valid, true);
  assert.equal(stgPreview.environmentId, envId);
  assert.equal(stgPreview.environmentKind, "registered_staging");
  assert.equal(stgPreview.mappedCount, 4);
  assert.equal(stgPreview.blockedCount, 1);

  // 6. Execute uploaded_csv run against Unity Staging:
  //    - STG-01 & STG-02 pass
  //    - STG-03 fails with evidence -> creates 1 Bug Report draft
  //    - STG-04 encounters network timeout on /cart -> blocked (NO false Bug Report draft!)
  //    - STG-05 unsupported WebGL -> blocked (NO Bug Report draft!)
  const runKey1 = "44444444-4444-4444-8444-444444444402";
  const stgRunReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "unity-staging-cases.csv",
    stagingCsv,
    { environmentId: envId, note: "Sesi Unity Staging pertama" },
  );
  const stgRun1 = await createAndRunTestingSession(
    stgRunReq,
    ownerA.client,
    dummyConfig,
    "owner-stg-a",
    runKey1,
    stagingLoader,
    activeRuntime,
  );
  assert.equal(stgRun1.status, 201);
  assert.equal(stgRun1.payload.replay, false);
  assert.equal(stgRun1.payload.run.environment, "registered_staging");
  assert.equal(stgRun1.payload.run.mode, "registered_staging_readonly");
  assert.equal(stgRun1.payload.run.testEnvironmentId, envId);
  assert.equal(stgRun1.payload.run.environmentName, "Unity Staging");
  assert.equal(stgRun1.payload.run.counts.passed, 2);
  assert.equal(stgRun1.payload.run.counts.failed, 1);
  assert.equal(stgRun1.payload.run.counts.blocked, 2);
  assert.equal(stgRun1.payload.run.bugDrafts?.length, 1);
  assert.equal(ownerA.state.bugDrafts.length, 1);
  assert.equal(ownerA.state.bugDrafts[0].environment, "registered_staging");
  assert.equal(ownerA.state.bugDrafts[0].test_environment_id, envId);

  const timeoutCase = stgRun1.payload.run.cases?.find(c => c.caseKey === "STG-04");
  assert.equal(timeoutCase?.status, "blocked");
  assert.equal(timeoutCase?.bugDraftId, null);
  assert.match(timeoutCase?.blockReason ?? "", /Gangguan koneksi/i);

  // /pricing was shared by STG-02 and STG-03, so only 3 GETs total ("/portal", "/pricing", "/cart")
  assert.deepEqual(fetchCalls.map(f => f.path), ["/portal", "/pricing", "/cart"]);
  fetchCalls.length = 0;

  // 7. Idempotent retry returns replay: true without making any network calls or duplicating Bug Report drafts.
  const retryStgReq = buildMultipartRequest(
    "https://app.example.invalid/api/v1/testing/runs",
    "unity-staging-cases.csv",
    stagingCsv,
    { environmentId: envId, note: "Sesi Unity Staging pertama" },
  );
  const stgReplay = await createAndRunTestingSession(
    retryStgReq,
    ownerA.client,
    dummyConfig,
    "owner-stg-a",
    runKey1,
    stagingLoader,
    activeRuntime,
  );
  assert.equal(stgReplay.status, 200);
  assert.equal(stgReplay.payload.replay, true);
  assert.equal(fetchCalls.length, 0);
  assert.equal(ownerA.state.bugDrafts.length, 1);

  // 8. Second run from saved job_version against Unity Staging deduplicates the Bug Report draft (occurrenceCount = 2).
  const runKey2 = "44444444-4444-4444-8444-444444444403";
  const stgJobVerReq = new Request("https://app.example.invalid/api/v1/testing/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sourceKind: "job_version",
      environmentId: envId,
      jobId: JOB_ID,
      deliverableId: DELIV_ID,
      versionId: VER_ID,
      note: "Rerun dari versi tersimpan",
    }),
  });
  const stgRun2 = await createAndRunTestingSession(
    stgJobVerReq,
    ownerA.client,
    dummyConfig,
    "owner-stg-a",
    runKey2,
    stagingLoader,
    activeRuntime,
  );
  assert.equal(stgRun2.status, 201);
  assert.equal(ownerA.state.bugDrafts.length, 1);
  assert.equal(ownerA.state.bugDrafts[0].occurrence_count, 2);

  // 9. Export tested copy CSV & verify immutable source CSV.
  const exportRes = await exportTestingRunCsv(ownerA.client, dummyConfig, "owner-stg-a", stgRun1.payload.run.runId, stagingLoader);
  assert.equal(exportRes.status, 200);
  const exportedCsv = await exportRes.text();
  assert.match(exportedCsv, /staging_page_visible_text/);
  assert.match(exportedCsv, /Enterprise Plus Unlimited/);

  const srcRes = await downloadTestingRunSourceCsv(ownerA.client, dummyConfig, "owner-stg-a", stgRun1.payload.run.runId, stagingLoader);
  assert.equal(await srcRes.text(), stagingCsv);

  // 10. Saved environment selection can switch cleanly back to synthetic_fixture.
  const selectReq = new Request("https://app.example.invalid/api/v1/testing/environments/select", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ environmentId: "synthetic_fixture" }),
  });
  const switched = await selectTestingEnvironment(selectReq, ownerA.client, activeRuntime);
  assert.equal(switched.selectedEnvironmentId, "synthetic_fixture");

  // 11. Delete is owner-only and refuses environments already referenced by runs/bug drafts.
  await assert.rejects(
    () => deleteTestingEnvironment(ownerA.client, envId, activeRuntime),
    (err: unknown) => err instanceof Fault && err.status === 409 && err.code === "ENVIRONMENT_IN_USE",
  );

  const tempKey = "44444444-4444-4444-8444-444444444404";
  const tempReq = new Request("https://app.example.invalid/api/v1/testing/environments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Temp Staging",
      baseUrl: "https://temp.unity-portal.net",
      entryPath: "/temp",
    }),
  });
  const tempEnv = await createTestingEnvironment(tempReq, ownerA.client, tempKey, activeRuntime);
  const removed = await deleteTestingEnvironment(ownerA.client, tempEnv.payload.environment.environmentId, activeRuntime);
  assert.equal(removed.deletedEnvironmentId, tempEnv.payload.environment.environmentId);
  assert.equal(removed.selectedEnvironmentId, "synthetic_fixture");
  assert.equal((await listTestingEnvironments(ownerA.client, activeRuntime)).environments.length, 2);
});

test("Testing menu connection check is rate limited per owner after 10 checks per minute", async () => {
  const owner = makeFakeSupabase("owner-rate");
  const runtime = {
    fetcher: (async () => ({
      ok: true,
      statusCode: 200,
      html: "<html><head><title>Rate Limited Target</title></head><body>ok</body></html>",
      durationMs: 3,
    })) as StagingPageFetcher,
  };
  const createReq = new Request("https://app.example.invalid/api/v1/testing/environments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Rate Target",
      baseUrl: "https://rate.unity-portal.net",
      entryPath: "/ok",
    }),
  });
  const created = await createTestingEnvironment(createReq, owner.client, "44444444-4444-4444-8444-444444444501", runtime);
  const envId = created.payload.environment.environmentId;

  for (let i = 0; i < 10; i++) {
    const check = await checkTestingEnvironmentConnection(owner.client, envId, runtime);
    assert.equal(check.check.status, "ready", `check ${i + 1} should be allowed`);
  }
  await assert.rejects(
    () => checkTestingEnvironmentConnection(owner.client, envId, runtime),
    (err: unknown) => err instanceof Fault && err.status === 429 && err.code === "RATE_LIMITED",
  );
});

test("unggahan XLSX menjalankan fixture dan menyimpan v2 hasil privat secara idempoten", async () => {
  const owner = makeFakeSupabase("owner-workbook");
  const other = makeFakeSupabase("other-workbook", owner.state);
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet("Dashboard");
  sheet.getRow(12).values = [...WORKBOOK_COLUMNS];
  sheet.getCell(13, 4).value = "Buka halaman harga dari beranda";
  sheet.getCell(13, 8).value = "Buka halaman beranda lalu klik menu Harga";
  sheet.getCell(13, 9).value = 'Halaman harga terbuka dan menampilkan judul "Harga & Paket Fixture"';
  const original = Buffer.from(await wb.xlsx.writeBuffer());
  const fileSha256 = createHash("sha256").update(original).digest("hex");
  const request = () => {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(original)], "cases.xlsx"));
    return new Request("https://dashboard.example.invalid/api/v1/testing/runs", { method: "POST", body: form });
  };
  const preview = await previewTestingCsv(request(), owner.client, dummyConfig, "owner-workbook");
  assert.equal(preview.valid, true);
  assert.equal(preview.fileSha256, fileSha256);
  assert.equal(owner.state.workbooks.size, 0);

  const run = await createAndRunTestingSession(request(), owner.client, dummyConfig, "owner-workbook", IDEMP_UPLOAD_1);
  const runId = run.payload.run.runId;
  assert.equal(run.payload.run.sourceKind, "uploaded_xlsx");
  assert.equal(run.payload.run.fileSha256, fileSha256);
  assert.equal(run.payload.run.counts.passed, 1);
  assert.equal(owner.state.csvSources.length, 0);

  const replay = await createAndRunTestingSession(request(), owner.client, dummyConfig, "owner-workbook", IDEMP_UPLOAD_1);
  assert.equal(replay.payload.run.runId, runId);
  assert.equal(replay.payload.replay, true);
  await assert.rejects(downloadTestingRunXlsx(owner.client, dummyConfig, "owner-workbook", runId), { code: "RESULT_VERSION_NOT_FOUND" });
  const result = await exportTestingRunXlsx(owner.client, dummyConfig, "owner-workbook", runId);
  assert.equal(result.status, 201);
  assert.equal(result.payload.version.versionNumber, 2);
  const resultReplay = await exportTestingRunXlsx(owner.client, dummyConfig, "owner-workbook", runId);
  assert.equal(resultReplay.status, 200);
  assert.equal(resultReplay.payload.version.sha256, result.payload.version.sha256);
  assert.equal(owner.state.workbooks.size, 2);

  const source = await downloadUploadedTestingWorkbook(owner.client, "owner-workbook", runId);
  assert.deepEqual(Buffer.from(await source.arrayBuffer()), original);
  const output = await downloadTestingRunXlsx(owner.client, dummyConfig, "owner-workbook", runId);
  const outputBytes = await output.arrayBuffer();
  await wb.xlsx.load(outputBytes);
  assert.equal(wb.getWorksheet("Dashboard")?.getCell(13, 11).value, "Pass");

  await assert.rejects(downloadUploadedTestingWorkbook(other.client, "other-workbook", runId), { code: "TEST_RUN_NOT_FOUND" });
  await assert.rejects(downloadTestingRunXlsx(other.client, dummyConfig, "other-workbook", runId), { code: "TEST_RUN_NOT_FOUND" });
  await assert.rejects(exportTestingRunCsv(owner.client, dummyConfig, "owner-workbook", runId), { code: "CSV_SOURCE_UNAVAILABLE" });
  owner.state.workbooks.set(`owner-workbook/results/${runId}.xlsx`, new Uint8Array([1]));
  await assert.rejects(downloadTestingRunXlsx(owner.client, dummyConfig, "owner-workbook", runId), { code: "SOURCE_CHANGED" });
  owner.state.workbooks.set(`owner-workbook/sources/${fileSha256}.xlsx`, new Uint8Array([1]));
  await assert.rejects(downloadUploadedTestingWorkbook(owner.client, "owner-workbook", runId), { code: "SOURCE_CHANGED" });
});
