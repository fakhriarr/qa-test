import "./only";
import { randomUUID } from "node:crypto";
import { BUG_HUNT_ZERO_MESSAGE, type BugHuntResult, type BugHuntScan, type BugHuntSnapshot, type BugHuntTarget } from "../contracts/bug-hunt";

// Controlled static markup. The local parser only reads this exact fixture grammar.
const html = `<section aria-label="Hero"><a href="#overview">Ringkasan</a></section>
<section id="overview" aria-label="Tentang produk"></section>
<button type="button" aria-haspopup="dialog">Contact Us</button>
<a href="/help">Bantuan</a>
<a href="https://external.example.test/">Di luar scope</a>`;

export function scanBugHuntFixture(startUrl: string, revision: number, allowed: (url: string) => boolean): BugHuntScan {
  const page: BugHuntTarget = {
    id: randomUUID(), kind: "page", parentId: null, label: "Halaman awal",
    url: startUrl, locator: null, source: "scan", selected: true,
  };
  const child = (kind: "anchor" | "section" | "popup_trigger", label: string, url: string, locator: string | null): BugHuntTarget => ({
    id: randomUUID(), kind, parentId: page.id, label, url, locator, source: "scan", selected: true,
  });
  const targets = [page];
  for (const [, href, label] of html.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)) {
    const url = new URL(href, startUrl).href;
    if (!allowed(url)) continue;
    if (href.startsWith("#")) targets.push(child("anchor", label, url, href));
    else targets.push({ ...page, id: randomUUID(), label, url, selected: false });
  }
  for (const [, label] of html.matchAll(/<section aria-label="([^"]+)">/g)) {
    targets.push(child("section", label, page.url, `section[aria-label="${label}"]`));
  }
  for (const [, label] of html.matchAll(/<button type="button" aria-haspopup="dialog">([^<]+)<\/button>/g)) {
    targets.push(child("popup_trigger", label, page.url, 'button[aria-haspopup="dialog"]'));
  }
  return {
    scanId: randomUUID(), revision, targets, partial: true,
    warnings: ["Fixture HTML statis. JavaScript dan popup tidak dijalankan. Halaman tertaut belum dibuka."],
  };
}

export function simulateBugHunt(snapshot: BugHuntSnapshot, scenario: "one_bug" | "zero_bugs"): BugHuntResult {
  const [first, second] = snapshot.targets;
  return {
    mode: "fixture",
    resultVersion: 1,
    targets: snapshot.targets.map((target, index) => {
      if (index === 1) return { targetId: target.id, status: "skipped", reason: "Contoh fixture: langkah berikutnya membutuhkan aksi yang dilarang." };
      if (index === 2) return { targetId: target.id, status: "blocked", reason: "Contoh fixture: konten pendukung tidak tersedia." };
      return { targetId: target.id, status: "checked", reason: null };
    }),
    nextRunSuggestions: [{
      label: "Bantuan", url: new URL("/help", snapshot.brief.startUrl).href,
      reason: "Contoh kandidat untuk run berikutnya.",
    }].filter(item => !snapshot.targets.some(target => target.url === item.url)),
    needsConfirmation: second ? [{
      targetId: second.id, question: "Apa perilaku yang diharapkan?", evidence: "Skenario sintetis tanpa acceptance criteria.",
    }] : [],
    verifiedBugs: scenario === "one_bug" ? [{
      bugId: randomUUID(), targetId: first.id, title: "Contoh bug sintetis",
      steps: "Baca label pada fixture.", actual: "Label contoh tidak sesuai.", expected: "Label contoh sesuai brief.",
      evidence: "Data fixture nonresmi.",
    }] : [],
    summaryMessage: scenario === "zero_bugs" ? BUG_HUNT_ZERO_MESSAGE : null,
  };
}
