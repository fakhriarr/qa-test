"use client";

import { useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/affect/button";
import { Spinner } from "@/components/affect/spinner";
import { TextField } from "@/components/affect/text-field";
import type { ScanUpdate } from "@/contracts/hunt-scan";
import {
  canonicalHttpsOrigin, sealCredentialEnvelope, type CredentialEnvelope, type CredentialHandoffConfig,
} from "@/components/bug-hunt-credential";

export function ScanCounts({ stats }: Pick<ScanUpdate, "stats">) {
  return (
    <p className="tabular-nums" data-testid="scan-counts">
      URL ditemukan {stats.discovered} · dikunjungi {stats.visited} · dilewati {stats.skipped}
    </p>
  );
}

export type ScanDecision = { action: "finish" } | { action: "resume"; envelope: string };

// The panel only needs progress fields, so both Bug Hunt and Generate Test Case scan updates fit.
export type ScanPanelUpdate = Pick<ScanUpdate, "stats" | "status" | "reason" | "publicKey">;

const reasonText: Partial<Record<NonNullable<ScanPanelUpdate["reason"]>, string>> = {
  invalid: "Login belum berhasil. Periksa username dan password, lalu coba lagi.",
  expired: "Sesi login habis. Login ulang untuk melanjutkan scan yang sama.",
};

/** Encrypts the login for the worker. Only the worker holds the private key, and it opens one envelope. */
async function seal(publicKey: string, clear: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey("spki", Uint8Array.from(atob(publicKey), char => char.charCodeAt(0)),
    { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, clear))));
}

function LoginForm({ publicKey, origin, reason, decide, handoff, onHandoff, children }: {
  publicKey: string; origin: string; reason: ScanPanelUpdate["reason"]; decide: (choice: ScanDecision) => void;
  handoff?: CredentialHandoffConfig | null; onHandoff?: (envelope: CredentialEnvelope) => void;
  children: ReactNode;
}) {
  // Uncontrolled on purpose: the values never enter the draft, a request body or a form submission.
  const user = useRef<HTMLInputElement>(null);
  const pass = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const notice = error || (reason && reasonText[reason]);

  async function submit() {
    if (!user.current || !pass.current || busy) return;
    if (!user.current.reportValidity() || !pass.current.reportValidity()) return;
    const username = user.current.value;
    const password = pass.current.value;
    const clear = new TextEncoder().encode(JSON.stringify({ user: username, password }));
    if (clear.byteLength > 318) {
      setError("Gabungan username dan password terlalu panjang.");
      clear.fill(0);
      return;
    }
    setBusy(true);
    // One extra seal for Jess from the same credentials. It is never sent to the scan endpoint.
    const canonicalOrigin = canonicalHttpsOrigin(origin);
    let handoffEnvelope: CredentialEnvelope | null = null;
    try {
      if (handoff?.enabled && canonicalOrigin && onHandoff) {
        try {
          handoffEnvelope = await sealCredentialEnvelope(handoff.publicKey, handoff.keyId,
            { origin: canonicalOrigin, username, password });
        } catch {
          handoffEnvelope = null;
        }
      }
      const envelope = await seal(publicKey, clear);
      if (user.current) user.current.value = "";
      if (pass.current) pass.current.value = "";
      if (handoffEnvelope) onHandoff?.(handoffEnvelope);
      decide({ action: "resume", envelope });
    } catch {
      setError("Enkripsi tidak tersedia di browser ini. Buka dashboard lewat HTTPS.");
      setBusy(false);
    } finally {
      clear.fill(0);
    }
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    void submit();
  };

  return (
    <div className="mt-[12px]" role="group" aria-label="Login untuk Deep Scan">
      {notice && <p className="banner banner-error" role="alert">{notice}</p>}
      <p>
        Sebagian halaman <strong className="mono">{origin}</strong> meminta login. Gunakan akun uji.
        Isian dienkripsi, dipakai sekali untuk login, dan tidak disimpan. Sesinya ditutup saat scan selesai.
      </p>
      <div className="two-col-fields mt-[12px] max-md:grid-cols-1">
        <TextField ref={user} label="Username atau email" autoComplete="off" autoCapitalize="none" spellCheck={false}
          required maxLength={160} disabled={busy} onKeyDown={onKeyDown} />
        <TextField ref={pass} label="Password" type="password" autoComplete="off"
          required maxLength={192} disabled={busy} onKeyDown={onKeyDown} />
      </div>
      <div className="mt-[14px] flex flex-wrap gap-[8px]">
        <Button type="button" variant="primary" disabled={busy} onClick={() => void submit()}>Login dan Lanjutkan Scan</Button>
        <div className="ml-auto flex flex-wrap justify-end gap-[8px]">{children}</div>
      </div>
    </div>
  );
}

export function ScanProgressPanel({ update, origin, decide, cancel, handoff, onHandoff }: {
  update: ScanPanelUpdate | null;
  origin: string;
  decide: (choice: ScanDecision) => void;
  cancel: () => void;
  handoff?: CredentialHandoffConfig | null;
  onHandoff?: (envelope: CredentialEnvelope) => void;
}) {
  const login = update?.status === "login" && update.publicKey;
  const manual = update?.status === "manual";
  const actions = (
    <>
      {(login || manual) && (
        <Button type="button" variant="secondary" onClick={() => decide({ action: "finish" })}>
          {login ? "Lewati login" : "Pakai hasil saat ini"}
        </Button>
      )}
      <Button type="button" variant="primary" className="button-danger scan-cancel" onClick={cancel}>Batalkan Scan</Button>
    </>
  );
  return (
    <section className={`banner transition-colors has-[.scan-cancel:hover]:border-danger-border ${login || manual ? "banner-warn" : "banner-info"}`} aria-label="Progres Deep Scan">
      <div role="status">
        <strong className="inline-flex items-center gap-[8px]">
          {!login && !manual && <Spinner size={14} />}
          {manual ? "Perlu login manual" : login ? "Perlu login" : "Memindai halaman…"}
        </strong>
        {update && <ScanCounts stats={update.stats} />}
      </div>
      {manual && (
        <p>
          {update.reason === "attempts"
            ? "Login gagal 3 kali, jadi percobaan dihentikan agar akun tidak terkunci. "
            : "Halaman ini memakai SSO, MFA, CAPTCHA, atau formulir yang tidak standar. "}
          Pakai hasil yang sudah ada, lalu tambahkan target manual atau gunakan QA Scan Import dari browser yang sudah login.
        </p>
      )}
      {login ? (
        <LoginForm key={login} publicKey={login} origin={origin} reason={update.reason} decide={decide}
          handoff={handoff} onHandoff={onHandoff}>
          {actions}
        </LoginForm>
      ) : (
        <div className="mt-[12px] flex flex-wrap gap-[8px]">{actions}</div>
      )}
    </section>
  );
}
