import "./only";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import {
  STAGING_ENTRY_LOAD_SCENARIO_ID,
  STAGING_NAVIGATION_TITLE_SCENARIO_ID,
  STAGING_VISIBLE_TEXT_SCENARIO_ID,
  stagingReadonlyPlanSchema,
  stagingRouteKeySchema,
  type EnvironmentConnectionStatus,
  type StagingReadonlyPlan,
  type StagingRouteKey,
  type StagingScenarioId,
} from "../contracts/testing";
import type { ApprovedScenario } from "../contracts/test-runs";

const BODY_LIMIT = 256 * 1024;
const REQUEST_TIMEOUT_MS = 4000;
const RUN_TOTAL_BUDGET_MS = 12_000;

const nonPublicIpv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  nonPublicIpv4.addSubnet(address, prefix, "ipv4");
}

export const APPROVED_STAGING_SCENARIOS: readonly ApprovedScenario[] = [
  {
    scenarioId: STAGING_ENTRY_LOAD_SCENARIO_ID,
    title: "Pemuatan halaman awal & judul staging terdaftar (baca-saja)",
    summary: "Membuka halaman awal (entry point) dari registry server dengan HTTP 200 tanpa redirect dan memastikan elemen <title> tidak kosong.",
    fixtureTarget: "registry://staging/entry",
    defaultCaseKeys: ["STG-ENTRY-001"],
    expectedOutcomeHint: "passed",
  },
  {
    scenarioId: STAGING_NAVIGATION_TITLE_SCENARIO_ID,
    title: "Navigasi rute tetap & verifikasi judul/heading staging (baca-saja)",
    summary: "Membuka salah satu rute tetap pada katalog staging server dan memverifikasi <title> atau heading utama memuat teks referensi.",
    fixtureTarget: "registry://staging/routes/*",
    defaultCaseKeys: ["STG-TITLE-001"],
    expectedOutcomeHint: "passed",
  },
  {
    scenarioId: STAGING_VISIBLE_TEXT_SCENARIO_ID,
    title: "Navigasi rute tetap & verifikasi teks fungsional staging (baca-saja)",
    summary: "Membuka salah satu rute tetap pada katalog staging server dan memverifikasi teks fungsional yang diharapkan tampil pada dokumen HTML.",
    fixtureTarget: "registry://staging/routes/*",
    defaultCaseKeys: ["STG-TEXT-001"],
    expectedOutcomeHint: "passed",
  },
];

const STAGING_SCENARIO_BY_ID = new Map<string, ApprovedScenario>(
  APPROVED_STAGING_SCENARIOS.map(s => [s.scenarioId, s]),
);

export function getApprovedStagingScenario(scenarioId: string): ApprovedScenario | null {
  return STAGING_SCENARIO_BY_ID.get(scenarioId) ?? null;
}

export function listApprovedStagingScenarios(): ApprovedScenario[] {
  return [...APPROVED_STAGING_SCENARIOS];
}

export type RegisteredStagingTarget = {
  readonly targetOrigin: string;
  readonly entryPath: string;
  readonly entryMarker: string | null;
  readonly routes: Readonly<Record<StagingRouteKey, string>>;
};

/**
 * Optional deployment-level allowlist. It only narrows which saved origins may run;
 * it is never the source of the request origin, entry path, or marker.
 */
export type StagingRegistryConfig = {
  readonly enabled: boolean;
  readonly target: RegisteredStagingTarget | null;
};

export type StagingEnvironmentRecord = {
  originUrl: string;
  entryPath?: string | null;
  entryMarker?: string | null;
  routes?: unknown;
};

export type StagingTargetResolution = {
  target: RegisteredStagingTarget | null;
  /** True only when an operator configured a deployment allowlist that excludes this origin. */
  allowlistBlocked: boolean;
  message: string | null;
};

const DEFAULT_STAGING_ROUTES: Readonly<Record<StagingRouteKey, string>> = {
  home: "/",
  pricing: "/pricing",
  docs: "/docs",
  download: "/download",
  cart: "/cart",
  contact: "/contact",
  about: "/about",
  catalog: "/catalog",
};

export function sanitizeRegistryOrigin(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed.length > 512 || /[\u0000-\u001f\u007f\s\\]/u.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    if (isIP(url.hostname) || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(url.hostname)) return null;
    if (/\.(?:local|localhost|internal|test|invalid|example|onion|home|lan)$/iu.test(url.hostname)) return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

function sanitizeFixedPath(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return fallback;
  if (
    trimmed.length > 200 ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    /[?#\\\u0000-\u001f\u007f\s]/u.test(trimmed) ||
    /(?:^|\/)\.\.?(?:\/|$)/u.test(trimmed)
  ) {
    return fallback;
  }
  return trimmed === "/" ? "/" : trimmed.replace(/\/+$/u, "");
}

/** Strict version for stored environment fields: unsafe input yields null instead of a silent fallback. */
export function sanitizeStoredStagingPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const sanitized = sanitizeFixedPath(trimmed, "");
  return sanitized === "" ? null : sanitized;
}

function sanitizeEntryMarker(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\s+/gu, " ");
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}

export function buildStagingRoutes(
  entryPath: string,
  rawRoutes: unknown,
): Record<StagingRouteKey, string> {
  const routes: Record<StagingRouteKey, string> = { ...DEFAULT_STAGING_ROUTES };
  if (rawRoutes && typeof rawRoutes === "object" && !Array.isArray(rawRoutes)) {
    for (const [key, value] of Object.entries(rawRoutes as Record<string, unknown>)) {
      const checkedKey = stagingRouteKeySchema.safeParse(key);
      const safePath = sanitizeStoredStagingPath(value);
      if (checkedKey.success && safePath) routes[checkedKey.data] = safePath;
    }
  }
  // The entry page is always the saved entry_path, never a route-map override.
  routes.home = entryPath;
  return routes;
}

export function readStagingRegistryConfig(
  env: Record<string, string | undefined> = process.env,
): StagingRegistryConfig {
  const rawOrigin = env.QA_STAGING_TARGET_ORIGIN ?? env.QA_UNITY_STAGING_ORIGIN;
  const targetOrigin = sanitizeRegistryOrigin(rawOrigin);
  if (!targetOrigin) {
    return { enabled: false, target: null };
  }

  const entryPath = sanitizeFixedPath(env.QA_STAGING_ENTRY_PATH, "/");
  const rawMarker = (env.QA_STAGING_ENTRY_MARKER ?? "").trim();
  const entryMarker = rawMarker.length > 0 ? rawMarker.slice(0, 200) : null;

  const routesJson = env.QA_STAGING_ROUTES_JSON?.trim();
  let rawRoutes: unknown = {};
  if (routesJson) {
    try {
      rawRoutes = JSON.parse(routesJson);
    } catch {
      rawRoutes = {};
    }
  }

  return {
    enabled: true,
    target: {
      targetOrigin,
      entryPath,
      entryMarker,
      routes: buildStagingRoutes(entryPath, rawRoutes),
    },
  };
}

/**
 * Builds the only request target used for an environment from stored owner-scoped data
 * plus the fixed route catalog. User/CSV input is never used directly as a request URL.
 */
export function resolveEnvironmentStagingTarget(
  record: StagingEnvironmentRecord,
  allowlist?: StagingRegistryConfig,
): StagingTargetResolution {
  const targetOrigin = sanitizeRegistryOrigin(record.originUrl);
  if (!targetOrigin) {
    return {
      target: null,
      allowlistBlocked: false,
      message: "URL dasar environment tidak memenuhi syarat HTTPS publik. Perbarui URL environment.",
    };
  }

  if (allowlist?.enabled && allowlist.target && targetOrigin !== allowlist.target.targetOrigin) {
    return {
      target: null,
      allowlistBlocked: true,
      message: "Origin environment tidak termasuk allowlist deployment (QA_STAGING_TARGET_ORIGIN). Hapus allowlist atau gunakan origin yang diizinkan operator.",
    };
  }

  const entryPath = sanitizeStoredStagingPath(record.entryPath ?? "/");
  if (!entryPath) {
    return {
      target: null,
      allowlistBlocked: false,
      message: "Path halaman awal tersimpan tidak valid. Perbaiki path (mulai '/', tanpa '..', query, atau fragmen).",
    };
  }

  return {
    target: {
      targetOrigin,
      entryPath,
      entryMarker: sanitizeEntryMarker(record.entryMarker),
      routes: buildStagingRoutes(entryPath, record.routes),
    },
    allowlistBlocked: false,
    message: null,
  };
}

/**
 * @deprecated Kept only for callers that still hold a deployment allowlist target.
 * New code must use resolveEnvironmentStagingTarget with stored environment data.
 */
export function resolveRegisteredStagingTarget(
  environmentOriginUrl: string,
  registry: StagingRegistryConfig,
): RegisteredStagingTarget | null {
  if (!registry.enabled || !registry.target) return null;
  if (environmentOriginUrl.trim().toLowerCase() !== registry.target.targetOrigin) return null;
  return registry.target;
}

export type StagingPageFetchOutcome =
  | {
      ok: true;
      statusCode: 200;
      html: string;
      durationMs: number;
    }
  | {
      ok: false;
      reason:
        | "dns_denied"
        | "redirect_blocked"
        | "unexpected_status"
        | "invalid_content_type"
        | "body_too_large"
        | "timeout_or_network";
      statusCode: number | null;
      message: string;
      durationMs: number;
    };

export type StagingPageFetcher = (
  registryOrigin: string,
  fixedPath: string,
) => Promise<StagingPageFetchOutcome>;

async function resolvePublicIpv4(hostname: string, signal: AbortSignal): Promise<string | null> {
  try {
    const list = await new Promise<LookupAddress[]>((resolve, reject) => {
      const onAbort = () => reject(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      lookup(hostname, { family: 4, all: true })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", onAbort));
    });
    if (list.length === 0) return null;
    for (const item of list) {
      if (item.family !== 4 || nonPublicIpv4.check(item.address, "ipv4")) {
        return null;
      }
    }
    return list[0].address;
  } catch {
    return null;
  }
}

export const defaultStagingPageFetcher: StagingPageFetcher = async (
  registryOrigin: string,
  fixedPath: string,
): Promise<StagingPageFetchOutcome> => {
  const t0 = Date.now();
  const safeOrigin = sanitizeRegistryOrigin(registryOrigin);
  const safePath = sanitizeFixedPath(fixedPath, "/");
  if (!safeOrigin) {
    return {
      ok: false,
      reason: "dns_denied",
      statusCode: null,
      message: "Origin target registry tidak memenuhi syarat HTTPS publik.",
      durationMs: Math.max(0, Date.now() - t0),
    };
  }

  const targetUrl = new URL(safePath, safeOrigin);
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const pinnedIp = await resolvePublicIpv4(targetUrl.hostname, signal);
  if (!pinnedIp) {
    return {
      ok: false,
      reason: "dns_denied",
      statusCode: null,
      message: "Resolusi DNS IPv4 publik gagal atau mengarah ke jaringan non-publik.",
      durationMs: Math.max(0, Date.now() - t0),
    };
  }

  return new Promise<StagingPageFetchOutcome>(resolve => {
    let settled = false;
    const finish = (outcome: StagingPageFetchOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };

    const req = httpsRequest(
      targetUrl,
      {
        method: "GET",
        signal,
        agent: false,
        family: 4,
        lookup: (_hostname, _options, cb) => cb(null, pinnedIp, 4),
        headers: {
          accept: "text/html",
          "accept-encoding": "identity",
          "user-agent": "QA-Dashboard-Staging-Readonly-Runner/1.0",
        },
      },
      res => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          finish({
            ok: false,
            reason: "redirect_blocked",
            statusCode: status,
            message: `Target mengembalikan redirect HTTP ${status}; redirect diblokir sesuai kebijakan keamanan.`,
            durationMs: Math.max(0, Date.now() - t0),
          });
          return;
        }
        if (status !== 200) {
          res.destroy();
          finish({
            ok: false,
            reason: "unexpected_status",
            statusCode: status,
            message: `Halaman target mengembalikan status HTTP ${status} (diharapkan 200).`,
            durationMs: Math.max(0, Date.now() - t0),
          });
          return;
        }
        const contentType = String(res.headers["content-type"] ?? "");
        const encoding = res.headers["content-encoding"];
        if (!/^text\/html\s*(?:;|$)/iu.test(contentType) || (encoding && encoding !== "identity")) {
          res.destroy();
          finish({
            ok: false,
            reason: "invalid_content_type",
            statusCode: status,
            message: "Respons target bukan dokumen text/html standar tanpa kompresi khusus.",
            durationMs: Math.max(0, Date.now() - t0),
          });
          return;
        }
        if (Number(res.headers["content-length"] ?? 0) > BODY_LIMIT) {
          res.destroy();
          finish({
            ok: false,
            reason: "body_too_large",
            statusCode: status,
            message: "Ukuran halaman melebihi batas aman 256 KiB.",
            durationMs: Math.max(0, Date.now() - t0),
          });
          return;
        }

        const chunks: Buffer[] = [];
        let length = 0;
        res.on("error", () => {
          finish({
            ok: false,
            reason: "timeout_or_network",
            statusCode: status,
            message: "Koneksi terputus atau melewati batas waktu saat membaca respons HTML.",
            durationMs: Math.max(0, Date.now() - t0),
          });
        });
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > BODY_LIMIT) {
            res.destroy();
            finish({
              ok: false,
              reason: "body_too_large",
              statusCode: status,
              message: "Ukuran halaman melebihi batas aman 256 KiB.",
              durationMs: Math.max(0, Date.now() - t0),
            });
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const html = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length));
            finish({
              ok: true,
              statusCode: 200,
              html,
              durationMs: Math.max(0, Date.now() - t0),
            });
          } catch {
            finish({
              ok: false,
              reason: "invalid_content_type",
              statusCode: 200,
              message: "Encoding dokumen HTML bukan UTF-8 yang valid.",
              durationMs: Math.max(0, Date.now() - t0),
            });
          }
        });
      },
    );

    req.on("error", () => {
      finish({
        ok: false,
        reason: "timeout_or_network",
        statusCode: null,
        message: "Target staging tidak dapat dijangkau dalam batas waktu 4 detik.",
        durationMs: Math.max(0, Date.now() - t0),
      });
    });
    req.end();
  });
};

export type SafeHtmlSnapshot = {
  title: string;
  headings: string[];
  visibleText: string;
};

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}

export function extractSafeHtmlSnapshot(html: string): SafeHtmlSnapshot {
  const withoutComments = html.replace(/<!--[\s\S]*?(?:-->|$)/gu, " ");
  const titleMatch = withoutComments.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu);
  const rawTitle = titleMatch?.[1] ? decodeBasicEntities(titleMatch[1].replace(/<[^>]+>/gu, " ")) : "";
  const title = rawTitle.slice(0, 300);

  const strippedBlocks = withoutComments.replace(
    /<(script|style|noscript|template|svg|iframe|object)\b[^>]*>[\s\S]*?<\/\1>/giu,
    " ",
  );

  const headings: string[] = [];
  for (const hMatch of strippedBlocks.matchAll(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/giu)) {
    const cleaned = decodeBasicEntities(hMatch[1].replace(/<[^>]+>/gu, " ")).slice(0, 200);
    if (cleaned.length > 0 && !headings.includes(cleaned)) {
      headings.push(cleaned);
      if (headings.length >= 10) break;
    }
  }

  const visibleText = decodeBasicEntities(strippedBlocks.replace(/<[^>]+>/gu, " ")).slice(0, 16_384);
  return { title, headings, visibleText };
}

export async function performStagingConnectionCheck(params: {
  environmentId: string;
  target: RegisteredStagingTarget | null;
  allowlistBlocked?: boolean;
  invalidMessage?: string | null;
  fetcher?: StagingPageFetcher;
}): Promise<{
  reachable: boolean;
  registryMatched: boolean;
  status: EnvironmentConnectionStatus;
  checkedPath: string | null;
  httpStatus: number | null;
  pageTitle: string | null;
  markerExpected: string | null;
  markerMatched: boolean;
  latencyMs: number;
  checkedAt: string;
  message: string;
}> {
  const checkedAt = new Date().toISOString();
  const target = params.target;
  if (!target) {
    if (params.allowlistBlocked) {
      return {
        reachable: false,
        registryMatched: false,
        status: "unregistered_target",
        checkedPath: null,
        httpStatus: null,
        pageTitle: null,
        markerExpected: null,
        markerMatched: false,
        latencyMs: 0,
        checkedAt,
        message: params.invalidMessage
          ?? "Origin environment tidak termasuk allowlist deployment (QA_STAGING_TARGET_ORIGIN). Hapus allowlist atau gunakan origin yang diizinkan operator.",
      };
    }
    return {
      reachable: false,
      registryMatched: false,
      status: "connection_blocked",
      checkedPath: null,
      httpStatus: null,
      pageTitle: null,
      markerExpected: null,
      markerMatched: false,
      latencyMs: 0,
      checkedAt,
      message: params.invalidMessage
        ?? "Environment belum memiliki URL/path target yang valid. Perbarui environment dari dashboard.",
    };
  }

  const fetcher = params.fetcher ?? defaultStagingPageFetcher;
  const outcome = await fetcher(target.targetOrigin, target.entryPath);
  if (!outcome.ok) {
    return {
      reachable: false,
      registryMatched: true,
      status: "connection_blocked",
      checkedPath: target.entryPath,
      httpStatus: outcome.statusCode,
      pageTitle: null,
      markerExpected: target.entryMarker,
      markerMatched: false,
      latencyMs: outcome.durationMs,
      checkedAt,
      message: `Cek koneksi baca-saja ke halaman awal (${target.entryPath}) belum berhasil: ${outcome.message}`,
    };
  }

  const snap = extractSafeHtmlSnapshot(outcome.html);
  if (!snap.title) {
    return {
      reachable: false,
      registryMatched: true,
      status: "connection_blocked",
      checkedPath: target.entryPath,
      httpStatus: 200,
      pageTitle: "",
      markerExpected: target.entryMarker,
      markerMatched: false,
      latencyMs: outcome.durationMs,
      checkedAt,
      message: `Halaman awal (${target.entryPath}) merespons HTTP 200, tetapi elemen <title> kosong sehingga kesiapan halaman belum terkonfirmasi.`,
    };
  }

  if (target.entryMarker) {
    const needle = target.entryMarker.toLowerCase();
    const matched = snap.title.toLowerCase().includes(needle) || snap.visibleText.toLowerCase().includes(needle);
    if (!matched) {
      return {
        reachable: false,
        registryMatched: true,
        status: "connection_blocked",
        checkedPath: target.entryPath,
        httpStatus: 200,
        pageTitle: snap.title,
        markerExpected: target.entryMarker,
        markerMatched: false,
        latencyMs: outcome.durationMs,
        checkedAt,
        message: `Halaman awal (${target.entryPath}) terbuka dengan judul "${snap.title}", tetapi penanda wajib "${target.entryMarker}" tidak ditemukan.`,
      };
    }
  }

  return {
    reachable: true,
    registryMatched: true,
    status: "ready",
    checkedPath: target.entryPath,
    httpStatus: 200,
    pageTitle: snap.title,
    markerExpected: target.entryMarker,
    markerMatched: true,
    latencyMs: outcome.durationMs,
    checkedAt,
    message: `Halaman awal (${target.entryPath}) berhasil dibuka secara baca-saja dengan judul "${snap.title}".`,
  };
}

export type StagingCaseInput = {
  caseKey: string;
  scenarioId: string | null;
  skipRequested: boolean;
  referenceExpected: string;
  stagingPlan: StagingReadonlyPlan | null;
  translationReason: string;
};

export type ExecutedStagingCaseResult = {
  caseKey: string;
  scenarioId: StagingScenarioId | null;
  status: "passed" | "failed" | "blocked" | "skipped";
  expected: string;
  actual: string;
  evidenceSummary: string;
  blockReason: string;
  durationMs: number;
  startedAt: string;
  finishedAt: string;
};

export async function executeRegisteredStagingCases(params: {
  target: RegisteredStagingTarget | null;
  cases: readonly StagingCaseInput[];
  fetcher?: StagingPageFetcher;
  invalidMessage?: string | null;
}): Promise<ExecutedStagingCaseResult[]> {
  const target = params.target;
  const fetcher = params.fetcher ?? defaultStagingPageFetcher;
  const pageCache = new Map<StagingRouteKey, StagingPageFetchOutcome>();
  const runStart = Date.now();
  const results: ExecutedStagingCaseResult[] = [];

  for (const item of params.cases) {
    const tCaseStart = Date.now();
    const startedAt = new Date(tCaseStart).toISOString();

    if (item.skipRequested) {
      results.push({
        caseKey: item.caseKey,
        scenarioId: null,
        status: "skipped",
        expected: item.referenceExpected,
        actual: "Dilewati atas pilihan pemilik sebelum eksekusi sesi.",
        evidenceSummary: "",
        blockReason: "",
        durationMs: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      continue;
    }

    const approved = item.scenarioId ? getApprovedStagingScenario(item.scenarioId) : null;
    const planParsed = stagingReadonlyPlanSchema.safeParse(item.stagingPlan);
    if (!approved || !planParsed.success) {
      results.push({
        caseKey: item.caseKey,
        scenarioId: null,
        status: "blocked",
        expected: item.referenceExpected,
        actual: "Tidak dijalankan karena case belum dipetakan ke skenario baca-saja staging terdaftar.",
        evidenceSummary: "",
        blockReason: item.translationReason || "Langkah CSV tidak cocok dengan katalog skenario baca-saja staging terdaftar.",
        durationMs: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      continue;
    }

    const scenarioId = approved.scenarioId as StagingScenarioId;
    const plan = planParsed.data;

    if (!target) {
      results.push({
        caseKey: item.caseKey,
        scenarioId,
        status: "blocked",
        expected: item.referenceExpected,
        actual: "Tidak dijalankan karena environment belum memiliki URL/path target yang valid.",
        evidenceSummary: "",
        blockReason: params.invalidMessage ?? "Environment belum memiliki URL/path target yang valid; koneksi tidak dijalankan.",
        durationMs: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      continue;
    }

    const fixedPath = target.routes[plan.routeKey];
    let fetchOutcome = pageCache.get(plan.routeKey);
    if (!fetchOutcome) {
      if (Date.now() - runStart > RUN_TOTAL_BUDGET_MS) {
        results.push({
          caseKey: item.caseKey,
          scenarioId,
          status: "blocked",
          expected: item.referenceExpected,
          actual: "Tidak dijalankan karena batas durasi sesi staging (12 detik) tercapai.",
          evidenceSummary: "",
          blockReason: "Gangguan koneksi/batas durasi sesi staging tercapai sebelum rute selesai dimuat.",
          durationMs: Math.max(0, Date.now() - tCaseStart),
          startedAt,
          finishedAt: new Date().toISOString(),
        });
        continue;
      }
      fetchOutcome = await fetcher(target.targetOrigin, fixedPath);
      pageCache.set(plan.routeKey, fetchOutcome);
    }

    // Gangguan koneksi / non-200 / redirect wajib dicatat sebagai 'blocked' (bukan 'failed' dan tanpa draf Bug Report).
    if (!fetchOutcome.ok) {
      results.push({
        caseKey: item.caseKey,
        scenarioId,
        status: "blocked",
        expected: item.referenceExpected,
        actual: `Halaman rute tetap ${fixedPath} tidak dapat diverifikasi karena gangguan target/koneksi.`,
        evidenceSummary: "",
        blockReason: `Gangguan koneksi/respons pada rute tetap ${fixedPath}: ${fetchOutcome.message}`,
        durationMs: Math.max(0, Date.now() - tCaseStart),
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      continue;
    }

    const snap = extractSafeHtmlSnapshot(fetchOutcome.html);
    if (plan.assertion === "entry_load") {
      const needle = plan.expectedText.trim();
      const hasTitle = snap.title.length > 0;
      const needleMatched = !needle || `${snap.title} ${snap.headings.join(" ")}`.toLowerCase().includes(needle.toLowerCase());
      const passed = hasTitle && needleMatched;
      const expected = needle
        ? `Halaman awal ${fixedPath} terbuka (HTTP 200) dan judul/heading memuat "${needle}".`
        : `Halaman awal ${fixedPath} terbuka (HTTP 200) dengan elemen <title> non-kosong.`;
      const actual = passed
        ? `Halaman ${fixedPath} merespons HTTP 200 dengan judul "${snap.title}".`
        : !hasTitle
          ? `Halaman ${fixedPath} merespons HTTP 200 tetapi elemen <title> kosong.`
          : `Judul aktual "${snap.title}" (heading: ${snap.headings.slice(0, 2).join(" | ") || "—"}) pada ${fixedPath} tidak memuat "${needle}".`;
      const evidenceSummary = `staging[GET ${fixedPath} -> 200] assertion=entry_load expected="${needle || "<non-empty title>"}" observed_title="${snap.title}" matched=${passed}`.slice(0, 1000);
      results.push({
        caseKey: item.caseKey,
        scenarioId,
        status: passed ? "passed" : "failed",
        expected,
        actual,
        evidenceSummary,
        blockReason: "",
        durationMs: Math.max(0, Date.now() - tCaseStart),
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      continue;
    }

    if (plan.assertion === "page_title") {
      const needle = plan.expectedText.trim();
      const haystack = `${snap.title} ${snap.headings.join(" ")}`.toLowerCase();
      const passed = needle.length > 0 && haystack.includes(needle.toLowerCase());
      const expected = `Judul atau heading utama halaman staging ${fixedPath} memuat "${needle}".`;
      const actual = passed
        ? `Judul "${snap.title}" / heading "${snap.headings[0] ?? "—"}" pada ${fixedPath} memuat "${needle}".`
        : `Judul aktual "${snap.title}" (heading: ${snap.headings.slice(0, 3).join(" | ") || "—"}) pada ${fixedPath} tidak memuat "${needle}".`;
      const evidenceSummary = `staging[GET ${fixedPath} -> 200] assertion=page_title expected="${needle}" observed_title="${snap.title}" headings="${snap.headings.slice(0, 3).join(" | ")}" matched=${passed}`.slice(0, 1000);
      results.push({
        caseKey: item.caseKey,
        scenarioId,
        status: passed ? "passed" : "failed",
        expected,
        actual,
        evidenceSummary,
        blockReason: "",
        durationMs: Math.max(0, Date.now() - tCaseStart),
        startedAt,
        finishedAt: new Date().toISOString(),
      });
      continue;
    }

    const needle = plan.expectedText.trim();
    const haystack = `${snap.title} ${snap.headings.join(" ")} ${snap.visibleText}`.toLowerCase();
    const passed = needle.length > 0 && haystack.includes(needle.toLowerCase());
    const expected = `Teks "${needle}" terlihat pada halaman staging ${fixedPath}.`;
    const snippet = snap.visibleText.slice(0, 140) || snap.title || "—";
    const actual = passed
      ? `Teks "${needle}" ditemukan pada halaman staging ${fixedPath} (judul "${snap.title}").`
      : `Teks "${needle}" tidak ditemukan pada halaman staging ${fixedPath} (judul "${snap.title}", cuplikan: "${snippet}").`;
    const evidenceSummary = `staging[GET ${fixedPath} -> 200] assertion=text_visible expected="${needle}" observed_title="${snap.title}" snippet="${snippet}" matched=${passed}`.slice(0, 1000);
    results.push({
      caseKey: item.caseKey,
      scenarioId,
      status: passed ? "passed" : "failed",
      expected,
      actual,
      evidenceSummary,
      blockReason: "",
      durationMs: Math.max(0, Date.now() - tCaseStart),
      startedAt,
      finishedAt: new Date().toISOString(),
    });
  }

  return results;
}
