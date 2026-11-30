import "./only";
import {
  STRUCTURED_SCENARIO_ID,
  structuredFixturePlanSchema,
  type CaseTranslationStatus,
  type FixtureControlId,
  type FixturePageId,
  type StructuredFixtureAction,
  type StructuredFixturePlan,
} from "../contracts/testing";
import { suggestScenarioForCaseKey } from "./test-scenarios";

export type FixturePageDefinition = {
  pageId: FixturePageId;
  path: string;
  title: string;
  heading: string;
  texts: readonly string[];
  controls: readonly FixtureControlId[];
};

// Fixed in-process synthetic project fixture (no external HTTP, no browser, no real target access).
export const PROJECT_FIXTURE_PAGES: Readonly<Record<FixturePageId, FixturePageDefinition>> = {
  home: {
    pageId: "home",
    path: "/",
    title: "Beranda Fixture Proyek",
    heading: "Solusi Digital Terpadu",
    texts: [
      "Mulai Sekarang",
      "Pelajari Lebih Lanjut",
      "Unduh",
      "Harga",
      "Dokumentasi",
      "Navigasi Utama",
      "Footer Hak Cipta",
    ],
    controls: ["cta_start", "nav_pricing", "nav_docs", "nav_download", "nav_cart", "nav_contact"],
  },
  pricing: {
    pageId: "pricing",
    path: "/pricing",
    title: "Harga & Paket Fixture",
    heading: "Pilih Paket Sesuai Kebutuhan",
    texts: ["Gratis", "Pro", "Enterprise", "Bandingkan Paket", "Mulai Uji Coba"],
    controls: ["btn_select_free", "btn_select_pro", "nav_docs", "nav_download", "nav_contact"],
  },
  docs: {
    pageId: "docs",
    path: "/docs",
    title: "Dokumentasi Fixture",
    heading: "Panduan Memulai",
    texts: ["API Reference", "Panduan Cepat", "Contoh Integrasi", "Cari Dokumentasi"],
    controls: ["nav_pricing", "nav_download", "nav_contact"],
  },
  download: {
    pageId: "download",
    path: "/download",
    title: "Unduh Aplikasi Fixture",
    heading: "Unduh Versi Terbaru",
    texts: ["Unduh untuk Windows", "Unduh untuk macOS", "Unduh untuk Linux", "Catatan Rilis"],
    controls: ["btn_download_installer", "nav_docs", "nav_pricing"],
  },
  cart: {
    pageId: "cart",
    path: "/cart",
    title: "Keranjang Fixture",
    heading: "Ringkasan Keranjang",
    // Intentionally displays "0 items" rather than "Keranjang belanja kosong" so fixture assertion failure + Bug Report draft is provable.
    texts: ["0 items", "Lanjutkan Belanja"],
    controls: ["nav_pricing", "nav_contact"],
  },
  contact: {
    pageId: "contact",
    path: "/contact",
    title: "Kontak & Dukungan Fixture",
    heading: "Hubungi Tim Dukungan",
    texts: ["Kirim Pesan", "Email", "Subjek", "Pesan berhasil dikirim"],
    controls: ["form_contact_submit", "nav_docs"],
  },
};

const CONTROL_TRANSITIONS: Readonly<Record<FixtureControlId, { nextPage?: FixturePageId; emittedText?: string }>> = {
  cta_start: { nextPage: "docs", emittedText: "Panduan Memulai" },
  nav_pricing: { nextPage: "pricing" },
  nav_docs: { nextPage: "docs" },
  nav_download: { nextPage: "download" },
  nav_cart: { nextPage: "cart" },
  nav_contact: { nextPage: "contact" },
  btn_select_free: { emittedText: "Paket Gratis dipilih" },
  btn_select_pro: { emittedText: "Paket Pro dipilih" },
  btn_download_installer: { emittedText: "Unduhan installer dimulai" },
  form_contact_submit: { emittedText: "Pesan berhasil dikirim" },
};

export type CsvCaseTranslation = {
  translationStatus: CaseTranslationStatus;
  scenarioId: string | null;
  actionPlan: StructuredFixturePlan | null;
  actionSummary: string;
  blockReason: string;
};

const DISALLOWED_SECURITY_RE = /\b(sql\s*injection|sqli|xss|cross[- ]site|csrf|ssrf|rce|exploit|payload|penetration|pentest|vulnerability|bypass\s+auth|brute\s*force|fuzzing|port\s*scan|nmap|nikto|burp|shellcode)\b/i;
const DISALLOWED_EXTERNAL_ENV_RE = /\b(unity\s+editor|webgl|3d\s+render|oauth|sso|google\s+login|apple\s+login|payment\s+gateway|kartu\s+kredit|credit\s+card|stripe|midtrans|recaptcha|captcha|viewport\s+mobile|responsive\s+breakpoint|video\s+playback|audio\s+playback|file\s+upload\s+binary|drag\s+and\s+drop|websocket|realtime\s+chat)\b/i;
const EXTERNAL_URL_RE = /https?:\/\/(?!fixture\.example\.invalid\b|staging\.example\.invalid\b|example\.invalid\b)[a-z0-9.-]+/i;

function detectPageId(text: string): FixturePageId | null {
  const lower = text.toLowerCase();
  if (/\b(pricing|harga|paket|plans?|subscription|langganan|biaya)\b/i.test(lower)) return "pricing";
  if (/\b(docs|documentation|dokumentasi|panduan|manual|api\s*reference|guide)\b/i.test(lower)) return "docs";
  if (/\b(download|unduh|installer|instalasi|rilis)\b/i.test(lower)) return "download";
  if (/\b(cart|keranjang|basket|checkout|bag)\b/i.test(lower)) return "cart";
  if (/\b(contact|kontak|dukungan|support|hubungi|help\s*desk)\b/i.test(lower)) return "contact";
  if (/\b(home|homepage|beranda|landing|halaman\s+utama|main\s+page|hero|footer|navbar|navigasi\s+utama)\b/i.test(lower)) return "home";
  return null;
}

function detectControlId(stepsAndTitle: string, startPage: FixturePageId): FixtureControlId | null {
  const lower = stepsAndTitle.toLowerCase();
  const hasClickIntent = /\b(klik|click|tekan|press|pilih|select|kirim|submit)\b/i.test(lower);
  if (!hasClickIntent) return null;

  if (/\b(kirim\s+pesan|submit\s+form|send\s+message|kirim\s+form)\b/i.test(lower)) return "form_contact_submit";
  if (/\b(unduh\s+installer|download\s+installer|tombol\s+unduh|download\s+button)\b/i.test(lower)) return "btn_download_installer";
  if (/\b(paket\s+pro|select\s+pro|pilih\s+pro)\b/i.test(lower)) return "btn_select_pro";
  if (/\b(paket\s+gratis|select\s+free|pilih\s+gratis)\b/i.test(lower)) return "btn_select_free";
  if (/\b(mulai\s+sekarang|get\s+started|cta)\b/i.test(lower)) return "cta_start";

  if (startPage === "home") {
    if (/\b(pricing|harga|paket)\b/i.test(lower)) return "nav_pricing";
    if (/\b(docs|dokumentasi|panduan)\b/i.test(lower)) return "nav_docs";
    if (/\b(download|unduh)\b/i.test(lower)) return "nav_download";
    if (/\b(cart|keranjang)\b/i.test(lower)) return "nav_cart";
    if (/\b(contact|kontak|dukungan)\b/i.test(lower)) return "nav_contact";
  }
  return null;
}

function extractQuotedText(text: string): string | null {
  const doubleMatch = text.match(/"([^"]{2,160})"/);
  if (doubleMatch?.[1]) return doubleMatch[1].trim();
  const singleMatch = text.match(/'([^']{2,160})'/);
  if (singleMatch?.[1]) return singleMatch[1].trim();
  return null;
}

function detectAssertion(
  expected: string,
  title: string,
  finalPage: FixturePageId,
  controlId: FixtureControlId | null,
): StructuredFixtureAction | null {
  const source = expected.trim() || title.trim();
  if (!source) return null;
  const lower = source.toLowerCase();
  const quoted = extractQuotedText(source);
  const asksTitle = /\b(judul|title|heading|header\s+utama|h1)\b/i.test(lower);

  if (quoted) {
    return asksTitle
      ? { action: "assert_page_title", expectedText: quoted }
      : { action: "assert_text_visible", expectedText: quoted };
  }

  // Known explicit non-quoted functional assertions on project fixture.
  if (/\bkeranjang\s+belanja\s+kosong\b/i.test(lower) || /\bempty\s+cart\b/i.test(lower)) {
    return { action: "assert_text_visible", expectedText: "Keranjang belanja kosong" };
  }
  if (/\bpesan\s+berhasil\s+dikirim\b/i.test(lower) || /\bmessage\s+sent\b/i.test(lower)) {
    return { action: "assert_text_visible", expectedText: "Pesan berhasil dikirim" };
  }
  if (/\bunduhan\s+installer\s+dimulai\b/i.test(lower) || /\binstaller\s+download\b/i.test(lower)) {
    return { action: "assert_text_visible", expectedText: "Unduhan installer dimulai" };
  }
  if (/\bpaket\s+pro\s+dipilih\b/i.test(lower)) {
    return { action: "assert_text_visible", expectedText: "Paket Pro dipilih" };
  }
  if (/\bpaket\s+gratis\s+dipilih\b/i.test(lower)) {
    return { action: "assert_text_visible", expectedText: "Paket Gratis dipilih" };
  }

  // Explicit page navigation / title load expectation (e.g., "Halaman harga terbuka dan menampilkan judul").
  if (/\b(terbuka|dimuat|ditampilkan|loaded|displayed|opens?|navigasi\s+berhasil|menuju\s+halaman|redirect\s+ke\s+halaman)\b/i.test(lower)) {
    const pageDef = PROJECT_FIXTURE_PAGES[finalPage];
    if (controlId && CONTROL_TRANSITIONS[controlId].emittedText && /\b(berhasil|sukses|konfirmasi|dimulai|dipilih)\b/i.test(lower)) {
      return { action: "assert_text_visible", expectedText: CONTROL_TRANSITIONS[controlId].emittedText };
    }
    return { action: "assert_page_title", expectedText: pageDef.title };
  }

  // Explicit "menampilkan teks X" or "displays X" without quotes (bounded length).
  const displayMatch = source.match(/(?:menampilkan\s+(?:judul|teks|pesan|heading)\s+|displays?\s+(?:title|text|message|heading)\s+|shows?\s+)([A-Za-z0-9][A-Za-z0-9 &.,:/-]{1,80})/i);
  if (displayMatch?.[1]) {
    const cleaned = displayMatch[1].trim().replace(/[.;]+$/, "");
    if (cleaned.length >= 2) {
      return asksTitle
        ? { action: "assert_page_title", expectedText: cleaned }
        : { action: "assert_text_visible", expectedText: cleaned };
    }
  }

  return null;
}

function summarizePlan(plan: StructuredFixturePlan): string {
  return plan.steps.map(step => {
    if (step.action === "navigate_fixture_page") return `buka(${step.pageId})`;
    if (step.action === "click_fixture_control") return `klik(${step.controlId})`;
    if (step.action === "assert_page_title") return `cek_judul("${step.expectedText}")`;
    return `cek_teks("${step.expectedText}")`;
  }).join(" → ");
}

export function translateCsvCaseToFixturePlan(input: {
  caseKey: string;
  module: string;
  title: string;
  steps: string;
  expected: string;
}): CsvCaseTranslation {
  // 1. Backward compatibility: keep legacy 5 predefined synthetic fixture IDs working as before.
  const legacyScenarioId = suggestScenarioForCaseKey(input.caseKey);
  if (legacyScenarioId) {
    return {
      translationStatus: "mapped_legacy",
      scenarioId: legacyScenarioId,
      actionPlan: null,
      actionSummary: `Skenario fixture pradefinisi (${legacyScenarioId})`,
      blockReason: "",
    };
  }

  const combined = `${input.module} ${input.title} ${input.steps} ${input.expected}`.trim();

  // 2. Security & scope guards (CSV is strictly reference data; never allow security probing or external/real targets).
  if (DISALLOWED_SECURITY_RE.test(combined)) {
    return {
      translationStatus: "blocked",
      scenarioId: null,
      actionPlan: null,
      actionSummary: "",
      blockReason: "Langkah mengarah pada pengujian keamanan/eksploit yang tidak diizinkan pada runner fungsional fixture.",
    };
  }

  if (EXTERNAL_URL_RE.test(combined)) {
    return {
      translationStatus: "blocked",
      scenarioId: null,
      actionPlan: null,
      actionSummary: "",
      blockReason: "Langkah merujuk URL eksternal di luar fixture in-process proyek (akses situs target nyata/Unity belum diaktifkan).",
    };
  }

  if (DISALLOWED_EXTERNAL_ENV_RE.test(combined)) {
    return {
      translationStatus: "blocked",
      scenarioId: null,
      actionPlan: null,
      actionSummary: "",
      blockReason: "Langkah membutuhkan browser nyata, autentikasi eksternal, atau environment Unity nyata yang belum tersedia pada fixture in-process.",
    };
  }

  // 3. Determine initial fixture page from steps/title/module.
  const stepSource = input.steps.trim() || `${input.module} ${input.title}`.trim();
  const startPage = detectPageId(stepSource) ?? detectPageId(`${input.module} ${input.title} ${input.expected}`);
  if (!startPage) {
    return {
      translationStatus: "blocked",
      scenarioId: null,
      actionPlan: null,
      actionSummary: "",
      blockReason: "Halaman fixture proyek tidak dapat dipetakan secara pasti dari langkah/modul CSV (langkah ambigu atau di luar cakupan fixture).",
    };
  }

  const actions: StructuredFixtureAction[] = [
    { action: "navigate_fixture_page", pageId: startPage },
  ];

  let activePage: FixturePageId = startPage;
  const controlId = detectControlId(stepSource, startPage);
  if (controlId && PROJECT_FIXTURE_PAGES[activePage].controls.includes(controlId)) {
    actions.push({ action: "click_fixture_control", controlId });
    const transition = CONTROL_TRANSITIONS[controlId];
    if (transition.nextPage) {
      activePage = transition.nextPage;
    }
  }

  const assertion = detectAssertion(input.expected, input.title, activePage, controlId);
  if (!assertion) {
    return {
      translationStatus: "blocked",
      scenarioId: null,
      actionPlan: null,
      actionSummary: "",
      blockReason: "Expected Result terlalu ambigu untuk diterjemahkan menjadi assertion judul/teks tervalidasi pada fixture.",
    };
  }
  actions.push(assertion);

  const parsed = structuredFixturePlanSchema.safeParse({ pageId: startPage, steps: actions });
  if (!parsed.success) {
    return {
      translationStatus: "blocked",
      scenarioId: null,
      actionPlan: null,
      actionSummary: "",
      blockReason: "Rencana tindakan hasil terjemahan tidak lolos validasi skema tindakan fixture terbatas.",
    };
  }

  return {
    translationStatus: "translated",
    scenarioId: STRUCTURED_SCENARIO_ID,
    actionPlan: parsed.data,
    actionSummary: summarizePlan(parsed.data),
    blockReason: "",
  };
}

// In-process mirror of the DB SECURITY DEFINER evaluator for synthetic unit tests & consistency checks.
export function executeStructuredFixturePlan(
  plan: StructuredFixturePlan | null,
  skipRequested: boolean,
  referenceExpected: string,
  translationReason = "",
): {
  status: "passed" | "failed" | "blocked" | "skipped";
  expected: string;
  actual: string;
  evidenceSummary: string;
  blockReason: string;
  durationMs: number;
} {
  const t0 = Date.now();
  if (skipRequested) {
    return {
      status: "skipped",
      expected: referenceExpected,
      actual: "Dilewati atas pilihan pemilik sebelum eksekusi sesi.",
      evidenceSummary: "",
      blockReason: "",
      durationMs: Math.max(0, Date.now() - t0),
    };
  }

  const validated = structuredFixturePlanSchema.safeParse(plan);
  if (!validated.success) {
    return {
      status: "blocked",
      expected: referenceExpected,
      actual: "Tidak dijalankan karena tidak ada rencana tindakan fixture tervalidasi.",
      evidenceSummary: "",
      blockReason: translationReason || "Langkah CSV ambigu atau belum didukung oleh katalog tindakan fixture terbatas.",
      durationMs: Math.max(0, Date.now() - t0),
    };
  }

  let currentPage: FixturePageDefinition = PROJECT_FIXTURE_PAGES[validated.data.pageId];
  const dynamicTexts: string[] = [];
  const trace: string[] = [];

  for (const step of validated.data.steps) {
    if (step.action === "navigate_fixture_page") {
      currentPage = PROJECT_FIXTURE_PAGES[step.pageId];
      trace.push(`navigate(${currentPage.path})`);
    } else if (step.action === "click_fixture_control") {
      if (!currentPage.controls.includes(step.controlId)) {
        return {
          status: "blocked",
          expected: referenceExpected,
          actual: `Kontrol "${step.controlId}" tidak tersedia di halaman fixture ${currentPage.path}.`,
          evidenceSummary: "",
          blockReason: `Kontrol fixture "${step.controlId}" tidak ditemukan pada halaman ${currentPage.path}.`,
          durationMs: Math.max(0, Date.now() - t0),
        };
      }
      trace.push(`click(${step.controlId})`);
      const tr = CONTROL_TRANSITIONS[step.controlId];
      if (tr.emittedText) dynamicTexts.push(tr.emittedText);
      if (tr.nextPage) {
        currentPage = PROJECT_FIXTURE_PAGES[tr.nextPage];
        trace.push(`redirect(${currentPage.path})`);
      }
    } else if (step.action === "assert_page_title") {
      const needle = step.expectedText.toLowerCase();
      const haystack = `${currentPage.title} ${currentPage.heading}`.toLowerCase();
      const matched = haystack.includes(needle);
      const expected = `Judul/heading halaman fixture (${currentPage.path}) memuat "${step.expectedText}".`;
      const actual = matched
        ? `Judul "${currentPage.title}" dan heading "${currentPage.heading}" pada ${currentPage.path} sesuai.`
        : `Judul aktual "${currentPage.title}" (heading "${currentPage.heading}") pada ${currentPage.path} tidak memuat "${step.expectedText}".`;
      const evidenceSummary = `fixture[${currentPage.path}] steps=[${trace.join(" -> ")}] assert_page_title expected="${step.expectedText}" observed_title="${currentPage.title}" observed_heading="${currentPage.heading}" matched=${matched}`;
      return {
        status: matched ? "passed" : "failed",
        expected,
        actual,
        evidenceSummary,
        blockReason: "",
        durationMs: Math.max(0, Date.now() - t0),
      };
    } else if (step.action === "assert_text_visible") {
      const needle = step.expectedText.toLowerCase();
      const visibleList = [currentPage.title, currentPage.heading, ...currentPage.texts, ...dynamicTexts];
      const matched = visibleList.some(item => item.toLowerCase().includes(needle));
      const expected = `Teks "${step.expectedText}" terlihat pada halaman fixture ${currentPage.path}.`;
      const actual = matched
        ? `Teks "${step.expectedText}" ditemukan pada halaman fixture ${currentPage.path}.`
        : `Teks "${step.expectedText}" tidak ditemukan pada halaman fixture ${currentPage.path} (konten terlihat: ${visibleList.slice(0, 5).join(" | ")}).`;
      const evidenceSummary = `fixture[${currentPage.path}] steps=[${trace.join(" -> ")}] assert_text_visible expected="${step.expectedText}" observed=[${visibleList.slice(0, 5).join(" | ")}] matched=${matched}`;
      return {
        status: matched ? "passed" : "failed",
        expected,
        actual,
        evidenceSummary,
        blockReason: "",
        durationMs: Math.max(0, Date.now() - t0),
      };
    }
  }

  return {
    status: "blocked",
    expected: referenceExpected,
    actual: "Rencana tindakan tidak memiliki assertion akhir.",
    evidenceSummary: "",
    blockReason: "Rencana tindakan fixture tidak memiliki langkah assertion yang tervalidasi.",
    durationMs: Math.max(0, Date.now() - t0),
  };
}
