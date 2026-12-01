import {
  createTestingEnvironmentSchema,
  environmentHttpsBaseUrlSchema,
  stagingEntryMarkerSchema,
  stagingEntryPathSchema,
  updateTestingEnvironmentSchema,
  type CreateTestingEnvironmentInput,
  type EnvironmentConnectionStatus,
  type RegisteredTestEnvironment,
  type TestingEnvironmentConnectionCheck,
  type UpdateTestingEnvironmentInput,
} from "../contracts/testing";

export type EnvironmentFormValues = {
  name: string;
  baseUrl: string;
  entryPath: string;
  entryMarker: string;
};

export type FormParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string };

export type FormTone = "neutral" | "info" | "active" | "done" | "problem";

const EMPTY_FORM: EnvironmentFormValues = { name: "", baseUrl: "", entryPath: "/", entryMarker: "" };

export function emptyEnvironmentForm(): EnvironmentFormValues {
  return { ...EMPTY_FORM };
}

export function environmentFormFrom(environment: RegisteredTestEnvironment): EnvironmentFormValues {
  return {
    name: environment.name,
    baseUrl: environment.baseUrl,
    entryPath: environment.entryPath || "/",
    entryMarker: environment.entryMarker ?? "",
  };
}

function firstIssue(error: { issues: Array<{ message: string }> }): string {
  return error.issues[0]?.message ?? "Periksa kembali isian environment.";
}

export function parseCreateEnvironmentForm(values: EnvironmentFormValues): FormParseResult<CreateTestingEnvironmentInput> {
  const parsed = createTestingEnvironmentSchema.safeParse({
    name: values.name,
    baseUrl: values.baseUrl,
    entryPath: values.entryPath.trim() === "" ? "/" : values.entryPath,
    entryMarker: values.entryMarker,
    setDefault: true,
  });
  if (!parsed.success) return { ok: false, message: firstIssue(parsed.error) };
  return { ok: true, data: parsed.data };
}

/**
 * Builds a PATCH body containing only fields that really changed, so an unchanged
 * form never sends a no-op update that would reset the stored connection status.
 */
export function parseUpdateEnvironmentForm(
  current: RegisteredTestEnvironment,
  values: EnvironmentFormValues,
): FormParseResult<UpdateTestingEnvironmentInput> {
  const pathParsed = stagingEntryPathSchema.safeParse(values.entryPath.trim() === "" ? "/" : values.entryPath);
  if (!pathParsed.success) return { ok: false, message: firstIssue(pathParsed.error) };

  const baseUrlParsed = environmentHttpsBaseUrlSchema.safeParse(values.baseUrl);
  if (!baseUrlParsed.success) return { ok: false, message: firstIssue(baseUrlParsed.error) };

  const markerParsed = stagingEntryMarkerSchema.safeParse(values.entryMarker);
  if (!markerParsed.success) return { ok: false, message: firstIssue(markerParsed.error) };

  const patch: Record<string, unknown> = {};
  if (values.name.trim() !== current.name) patch.name = values.name;
  if (baseUrlParsed.data !== current.baseUrl) patch.baseUrl = baseUrlParsed.data;
  if (pathParsed.data !== current.entryPath) patch.entryPath = pathParsed.data;
  if (markerParsed.data !== (current.entryMarker ?? "")) patch.entryMarker = markerParsed.data;

  if (Object.keys(patch).length === 0) {
    return { ok: false, message: "Belum ada perubahan pada environment ini." };
  }

  const parsed = updateTestingEnvironmentSchema.safeParse(patch);
  if (!parsed.success) return { ok: false, message: firstIssue(parsed.error) };
  return { ok: true, data: parsed.data };
}

export type EnvironmentRequestSpec = {
  path: string;
  method: "POST" | "PATCH" | "DELETE";
  json?: unknown;
  idempotencyKey?: string;
};

export function environmentPath(environmentId: string): string {
  return `/api/v1/testing/environments/${encodeURIComponent(environmentId)}`;
}

export function createEnvironmentRequest(
  input: CreateTestingEnvironmentInput,
  idempotencyKey: string,
): EnvironmentRequestSpec {
  return { path: "/api/v1/testing/environments", method: "POST", json: input, idempotencyKey };
}

export function updateEnvironmentRequest(
  environmentId: string,
  input: UpdateTestingEnvironmentInput,
): EnvironmentRequestSpec {
  return { path: environmentPath(environmentId), method: "PATCH", json: input };
}

export function deleteEnvironmentRequest(environmentId: string): EnvironmentRequestSpec {
  return { path: environmentPath(environmentId), method: "DELETE" };
}

export function checkEnvironmentRequest(environmentId: string): EnvironmentRequestSpec {
  return { path: `${environmentPath(environmentId)}/check`, method: "POST" };
}

export const CONNECTION_STATUS_META: Record<
  EnvironmentConnectionStatus,
  { label: string; tone: FormTone; guidance: string }
> = {
  ready: {
    label: "Siap — halaman awal terverifikasi",
    tone: "done",
    guidance: "",
  },
  unchecked: {
    label: "Belum dicek",
    tone: "neutral",
    guidance: "Klik Cek koneksi untuk memverifikasi halaman awal lewat server.",
  },
  unregistered_target: {
    label: "Cek belum berhasil",
    tone: "problem",
    guidance: "Periksa URL dasar, path halaman awal, dan teks harapan, lalu jalankan Cek koneksi lagi.",
  },
  connection_blocked: {
    label: "Koneksi terblokir / gagal",
    tone: "problem",
    guidance: "Periksa path halaman awal dan teks harapan. Pastikan halaman target dapat dibuka lewat HTTPS publik.",
  },
};

export type EnvironmentCheckView = {
  status: EnvironmentConnectionStatus;
  statusLabel: string;
  statusTone: FormTone;
  pageTitle: string;
  httpStatus: number | null;
  checkedPath: string;
  latencyMs: number | null;
  checkedAt: string | null;
  message: string;
  markerExpected: string;
  markerMatched: boolean | null;
  reachable: boolean;
  guidance: string;
  rows: Array<{ label: string; value: string }>;
};

function dash(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  return String(value);
}

export function environmentCheckView(
  environment: RegisteredTestEnvironment,
  check: TestingEnvironmentConnectionCheck | null | undefined,
): EnvironmentCheckView {
  const activeCheck = check && check.environmentId === environment.environmentId ? check : null;
  const status = activeCheck?.status ?? environment.connectionStatus;
  const meta = CONNECTION_STATUS_META[status];
  const pageTitle = activeCheck ? (activeCheck.pageTitle ?? "") : (environment.lastCheckedTitle ?? "");
  const httpStatus = activeCheck?.httpStatus ?? null;
  const checkedPath = activeCheck?.checkedPath ?? environment.checkedEntryPath ?? environment.entryPath ?? "/";
  const latencyMs = activeCheck?.latencyMs ?? null;
  const checkedAt = activeCheck?.checkedAt ?? environment.lastCheckedAt ?? null;
  const message = activeCheck?.message ?? environment.connectionMessage ?? "";
  const markerExpected = activeCheck?.markerExpected ?? environment.entryMarker ?? "";
  const markerMatched = activeCheck?.markerMatched ?? null;
  const reachable = activeCheck?.reachable ?? status === "ready";

  const guidanceParts: string[] = [];
  if (status !== "ready" && meta.guidance) guidanceParts.push(meta.guidance);
  if (activeCheck && status !== "ready" && markerExpected && markerMatched === false) {
    guidanceParts.push(`Teks harapan "${markerExpected}" belum ditemukan pada halaman awal.`);
  }

  return {
    status,
    statusLabel: meta.label,
    statusTone: meta.tone,
    pageTitle,
    httpStatus,
    checkedPath: checkedPath || "/",
    latencyMs,
    checkedAt,
    message,
    markerExpected,
    markerMatched,
    reachable,
    guidance: guidanceParts.join(" "),
    rows: [
      { label: "Status", value: meta.label },
      { label: "Judul halaman", value: dash(pageTitle) },
      { label: "Status HTTP", value: dash(httpStatus) },
      { label: "Path diperiksa", value: dash(checkedPath) },
      { label: "Latensi", value: latencyMs === null ? "—" : `${latencyMs} ms` },
      { label: "Pesan", value: dash(message) },
    ],
  };
}
