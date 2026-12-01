import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { apiRequest } from "../src/components/api-client";
import {
  CONNECTION_STATUS_META,
  checkEnvironmentRequest,
  createEnvironmentRequest,
  deleteEnvironmentRequest,
  environmentCheckView,
  environmentFormFrom,
  environmentPath,
  parseCreateEnvironmentForm,
  parseUpdateEnvironmentForm,
  updateEnvironmentRequest,
  type EnvironmentFormValues,
  type EnvironmentRequestSpec,
} from "../src/components/testing-environment-form";
import type {
  RegisteredTestEnvironment,
  TestingEnvironmentConnectionCheck,
} from "../src/contracts/testing";

const ENV_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ENV_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function environment(overrides: Partial<RegisteredTestEnvironment> = {}): RegisteredTestEnvironment {
  return {
    environmentId: ENV_ID,
    kind: "registered_staging",
    name: "Unity Staging",
    label: "Unity Staging",
    description: "https://staging.unity-integrated.com · Runner staging baca-saja.",
    baseUrl: "https://staging.unity-integrated.com",
    originUrl: "https://staging.unity-integrated.com",
    entryPath: "/",
    entryMarker: "",
    routes: { home: "/" },
    mode: "registered_staging_readonly",
    isBuiltIn: false,
    isRealTarget: true,
    isDefault: true,
    ready: false,
    registryMatched: true,
    checkedEntryPath: "/",
    connectionStatus: "unchecked",
    connectionMessage: "Environment siap diperiksa. Klik Cek koneksi untuk memverifikasi halaman awal.",
    lastCheckedTitle: "",
    lastCheckedAt: null,
    createdAt: "2026-11-30T09:00:00.000Z",
    updatedAt: "2026-11-30T09:00:00.000Z",
    ...overrides,
  };
}

function form(overrides: Partial<EnvironmentFormValues> = {}): EnvironmentFormValues {
  return {
    name: "Unity Staging",
    baseUrl: "https://staging.unity-integrated.com",
    entryPath: "/",
    entryMarker: "",
    ...overrides,
  };
}

function check(overrides: Partial<TestingEnvironmentConnectionCheck> = {}): TestingEnvironmentConnectionCheck {
  return {
    environmentId: ENV_ID,
    reachable: true,
    registryMatched: true,
    status: "ready",
    checkedPath: "/portal",
    httpStatus: 200,
    pageTitle: "Unity Portal",
    markerExpected: "Unity",
    markerMatched: true,
    latencyMs: 214,
    checkedAt: "2026-12-01T10:15:00.000Z",
    message: "Halaman awal (/portal) berhasil dibuka secara baca-saja dengan judul \"Unity Portal\".",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Form tambah: default path dan validasi klien ketat
// ---------------------------------------------------------------------------

test("form tambah memakai path '/' dan marker kosong saat field opsional dibiarkan", () => {
  const parsed = parseCreateEnvironmentForm(form({ entryPath: "", entryMarker: "" }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.data.entryPath, "/");
  assert.equal(parsed.data.entryMarker, "");
  assert.equal(parsed.data.setDefault, true);
  assert.equal(parsed.data.baseUrl, "https://staging.unity-integrated.com");
});

test("form tambah menerima path dan marker per environment", () => {
  const parsed = parseCreateEnvironmentForm(form({ entryPath: "/portal/login", entryMarker: "Unity Portal" }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.data.entryPath, "/portal/login");
  assert.equal(parsed.data.entryMarker, "Unity Portal");
});

test("form tambah menolak URL non-HTTPS, port non-standar, kredensial, query, dan fragmen", () => {
  for (const baseUrl of [
    "http://staging.unity-integrated.com",
    "https://staging.unity-integrated.com:8443",
    "https://user:pass@staging.unity-integrated.com",
    "https://staging.unity-integrated.com?next=/portal",
    "https://staging.unity-integrated.com#portal",
    "https://localhost",
    "https://127.0.0.1",
  ]) {
    const parsed = parseCreateEnvironmentForm(form({ baseUrl }));
    assert.equal(parsed.ok, false, `harus menolak ${baseUrl}`);
  }
});

test("form tambah menolak path tidak same-origin atau berbahaya", () => {
  for (const entryPath of [
    "portal",
    "//evil.example/portal",
    "/../secret",
    "/portal?debug=1",
    "/portal#top",
    "/portal\\evil",
    "https://evil.example/portal",
  ]) {
    const parsed = parseCreateEnvironmentForm(form({ entryPath }));
    assert.equal(parsed.ok, false, `harus menolak ${entryPath}`);
  }
});

// ---------------------------------------------------------------------------
// Form ubah: hanya field yang berubah, path/marker bisa diperbarui
// ---------------------------------------------------------------------------

test("form ubah mengirim hanya marker yang berubah", () => {
  const parsed = parseUpdateEnvironmentForm(environment(), form({ entryMarker: "Unity Portal" }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.data, { entryMarker: "Unity Portal" });
});

test("form ubah mengirim path yang berubah dan path kosong menjadi '/'", () => {
  const moveToPortal = parseUpdateEnvironmentForm(environment(), form({ entryPath: "/portal" }));
  assert.equal(moveToPortal.ok, true);
  if (moveToPortal.ok) assert.deepEqual(moveToPortal.data, { entryPath: "/portal" });

  const resetToRoot = parseUpdateEnvironmentForm(environment({ entryPath: "/portal" }), form({ entryPath: "" }));
  assert.equal(resetToRoot.ok, true);
  if (resetToRoot.ok) assert.deepEqual(resetToRoot.data, { entryPath: "/" });
});

test("form ubah tanpa perubahan ditolak agar status koneksi tidak ter-reset", () => {
  const parsed = parseUpdateEnvironmentForm(environment({ entryMarker: "Unity" }), form({ entryMarker: " Unity " }));
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.match(parsed.message, /Belum ada perubahan/u);
});

test("form ubah menolak path/URL berbahaya meski ada field lain yang berubah", () => {
  const badPath = parseUpdateEnvironmentForm(environment(), form({ name: "Ganti nama", entryPath: "/../admin" }));
  assert.equal(badPath.ok, false);

  const badUrl = parseUpdateEnvironmentForm(environment(), form({ entryMarker: "Unity", baseUrl: "http://staging.unity-integrated.com" }));
  assert.equal(badUrl.ok, false);
});

test("environmentFormFrom memuat path dan marker tersimpan untuk diedit", () => {
  const values = environmentFormFrom(environment({ entryPath: "/portal", entryMarker: "Unity Portal" }));
  assert.deepEqual(values, {
    name: "Unity Staging",
    baseUrl: "https://staging.unity-integrated.com",
    entryPath: "/portal",
    entryMarker: "Unity Portal",
  });
});

// ---------------------------------------------------------------------------
// Wiring API: semua lewat /api/v1, tidak ada URL target langsung
// ---------------------------------------------------------------------------

test("request builder memakai endpoint API dan meng-encode id environment", () => {
  const create = createEnvironmentRequest(
    { name: "Unity Staging", baseUrl: "https://staging.unity-integrated.com", entryPath: "/", entryMarker: "", setDefault: true },
    "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  );
  assert.equal(create.path, "/testing/environments");
  assert.equal(create.method, "POST");
  assert.equal(create.idempotencyKey, "cccccccc-cccc-4ccc-8ccc-cccccccccccc");

  assert.equal(environmentPath(ENV_ID), `/testing/environments/${ENV_ID}`);
  assert.equal(updateEnvironmentRequest(ENV_ID, { entryPath: "/portal" }).method, "PATCH");
  assert.equal(deleteEnvironmentRequest(ENV_ID).method, "DELETE");
  assert.equal(checkEnvironmentRequest(ENV_ID).path, `/testing/environments/${ENV_ID}/check`);
  assert.equal(checkEnvironmentRequest(ENV_ID).method, "POST");

  for (const spec of [
    create,
    updateEnvironmentRequest(ENV_ID, { entryPath: "/portal" }),
    deleteEnvironmentRequest(ENV_ID),
    checkEnvironmentRequest(ENV_ID),
  ]) {
    assert.equal(spec.path.startsWith("/testing/environments"), true);
    assert.equal(spec.path.startsWith("https://"), false);
    assert.equal(spec.path.includes("staging.unity-integrated.com"), false);
  }
});

test("apiRequest menambahkan prefix tepat sekali pada semua request environment", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  globalThis.fetch = async (input) => {
    paths.push(String(input));
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const requests = [
      createEnvironmentRequest({ name: "Test", baseUrl: "https://example.com", entryPath: "/", entryMarker: "", setDefault: false }, "key"),
      updateEnvironmentRequest(ENV_ID, { entryPath: "/portal" }),
      deleteEnvironmentRequest(ENV_ID),
      checkEnvironmentRequest(ENV_ID),
    ];
    for (const request of requests) await apiRequest(request.path, { method: request.method });
    assert.deepEqual(paths, [
      "/api/v1/testing/environments",
      `/api/v1/testing/environments/${ENV_ID}`,
      `/api/v1/testing/environments/${ENV_ID}`,
      `/api/v1/testing/environments/${ENV_ID}/check`,
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("alur tambah, ubah, cek, dan hapus berjalan pada API tiruan tanpa request jaringan", async () => {
  const store = new Map<string, RegisteredTestEnvironment>();
  const networkCalls: string[] = [];
  let seq = 0;

  async function mockApi(spec: EnvironmentRequestSpec): Promise<unknown> {
    if (/^https?:/u.test(spec.path)) networkCalls.push(spec.path);
    const match = spec.path.match(/^\/testing\/environments(?:\/([^/]+))?(?:\/check)?$/u);
    assert.ok(match, `path tiruan tidak dikenal: ${spec.path}`);

    if (spec.method === "POST" && !match[1]) {
      const body = spec.json as { name: string; baseUrl: string; entryPath: string; entryMarker: string };
      const created = environment({ ...body, environmentId: ENV_ID });
      store.set(ENV_ID, created);
      return { environment: created, selectedEnvironmentId: ENV_ID, environments: [created], replay: false };
    }
    if (spec.method === "PATCH" && match[1] && !spec.path.endsWith("/check")) {
      const current = store.get(match[1]);
      assert.ok(current, "environment harus ada");
      const updated = { ...current, ...(spec.json as Record<string, unknown>) };
      store.set(match[1], updated);
      return { environment: updated, selectedEnvironmentId: match[1], environments: [...store.values()] };
    }
    if (spec.method === "POST" && match[1] && spec.path.endsWith("/check")) {
      const current = store.get(match[1]);
      assert.ok(current, "environment harus ada");
      seq += 1;
      const result = check({ environmentId: match[1], checkedPath: current.entryPath ?? "/", latencyMs: 100 + seq });
      store.set(match[1], { ...current, connectionStatus: "ready", ready: true });
      return { environment: store.get(match[1]), check: result };
    }
    if (spec.method === "DELETE" && match[1]) {
      store.delete(match[1]);
      return { deletedEnvironmentId: match[1], selectedEnvironmentId: "synthetic_fixture", environments: [] };
    }
    throw new Error(`request tiruan tidak tertangani: ${spec.method} ${spec.path}`);
  }

  const createParsed = parseCreateEnvironmentForm(form({ entryPath: "/portal", entryMarker: "Unity Portal" }));
  assert.equal(createParsed.ok, true);
  if (!createParsed.ok) return;
  const created = await mockApi(createEnvironmentRequest(createParsed.data, "cccccccc-cccc-4ccc-8ccc-cccccccccccc")) as {
    environment: RegisteredTestEnvironment;
  };
  assert.equal(store.size, 1);
  assert.equal(created.environment.entryPath, "/portal");

  const updated = await mockApi(updateEnvironmentRequest(ENV_ID, { entryMarker: "Unity Portal Baru" })) as {
    environment: RegisteredTestEnvironment;
  };
  assert.equal(updated.environment.entryMarker, "Unity Portal Baru");
  assert.equal(updated.environment.entryPath, "/portal");

  const checked = await mockApi(checkEnvironmentRequest(ENV_ID)) as {
    check: TestingEnvironmentConnectionCheck;
  };
  assert.equal(checked.check.status, "ready");
  assert.equal(checked.check.checkedPath, "/portal");
  assert.equal(checked.check.httpStatus, 200);
  assert.equal(checked.check.pageTitle, "Unity Portal");
  assert.equal(checked.check.latencyMs, 101);

  const deleted = await mockApi(deleteEnvironmentRequest(ENV_ID)) as { deletedEnvironmentId: string };
  assert.equal(deleted.deletedEnvironmentId, ENV_ID);
  assert.equal(store.size, 0);
  assert.deepEqual(networkCalls, []);
});

// ---------------------------------------------------------------------------
// Tampilan status koneksi per environment
// ---------------------------------------------------------------------------

test("tampilan cek menampilkan status, judul, HTTP, path, latensi, dan pesan", () => {
  const view = environmentCheckView(environment({ entryPath: "/portal", entryMarker: "Unity" }), check());
  assert.equal(view.status, "ready");
  assert.equal(view.statusLabel, CONNECTION_STATUS_META.ready.label);
  assert.equal(view.statusTone, "done");
  assert.deepEqual(view.rows.map(row => row.label), [
    "Status",
    "Judul halaman",
    "Status HTTP",
    "Path diperiksa",
    "Latensi",
    "Pesan",
  ]);
  assert.equal(view.rows[1].value, "Unity Portal");
  assert.equal(view.rows[2].value, "200");
  assert.equal(view.rows[3].value, "/portal");
  assert.equal(view.rows[4].value, "214 ms");
  assert.match(view.rows[5].value, /berhasil dibuka/u);
  assert.equal(view.guidance, "");
});

test("status koneksi terpisah: env lain tidak memakai hasil cek environment ini", () => {
  const view = environmentCheckView(environment({ lastCheckedTitle: "Judul tersimpan" }), check({ environmentId: OTHER_ENV_ID }));
  assert.equal(view.status, "unchecked");
  assert.equal(view.pageTitle, "Judul tersimpan");
  assert.equal(view.httpStatus, null);
  assert.equal(view.latencyMs, null);
});

test("cek gagal memberi petunjuk path/teks harapan yang actionable", () => {
  const view = environmentCheckView(environment({ entryPath: "/portal", entryMarker: "Unity Portal" }), check({
    reachable: false,
    status: "connection_blocked",
    pageTitle: "Login",
    markerExpected: "Unity Portal",
    markerMatched: false,
    latencyMs: 95,
    message: "Halaman awal (/portal) terbuka dengan judul \"Login\", tetapi penanda wajib \"Unity Portal\" tidak ditemukan.",
  }));
  assert.equal(view.status, "connection_blocked");
  assert.match(view.guidance, /path halaman awal/u);
  assert.match(view.guidance, /teks harapan/u);
  assert.match(view.guidance, /Unity Portal/u);
  assert.equal(view.rows[4].value, "95 ms");
  assert.doesNotMatch(view.guidance, /QA_STAGING_TARGET_ORIGIN|hubungi operator|belum terdaftar di server/u);
});

test("salinan status tidak memakai pesan buntu operator atau env var Vercel", () => {
  const copy = Object.values(CONNECTION_STATUS_META)
    .map(item => `${item.label} ${item.guidance}`)
    .join(" ");
  assert.doesNotMatch(copy, /QA_STAGING_TARGET_ORIGIN|hubungi operator|belum terdaftar di server|registry deployment|redeploy/iu);
  assert.equal(CONNECTION_STATUS_META.unregistered_target.label, "Cek belum berhasil");
  assert.match(CONNECTION_STATUS_META.connection_blocked.guidance, /HTTPS/u);
});

// ---------------------------------------------------------------------------
// Batasan sumber: tanpa console, web storage, atau fetch target langsung
// ---------------------------------------------------------------------------

test("komponen environment bebas console, web storage, dan fetch URL target", () => {
  const files = [
    "src/components/testing-environment-form.ts",
    "src/components/testing-environments-card.tsx",
    "src/components/testing-workspace.tsx",
    "src/components/testing-run-detail.tsx",
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /\bconsole\.(?:log|warn|error|debug|info)/u, `${file} memakai console`);
    assert.doesNotMatch(source, /\b(?:localStorage|sessionStorage|indexedDB)\b/u, `${file} memakai web storage`);
    assert.doesNotMatch(source, /fetch\(\s*(?:selected|environment|env)\.?[A-Za-z]*[Bb]aseUrl/u, `${file} memanggil URL target langsung`);
  }
});
