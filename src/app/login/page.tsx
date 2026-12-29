"use client";

import { ThemeSelect } from "@/components/theme-select";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { loginSchema, passwordSchema, type SessionResponse } from "@/contracts";
import { Card } from "@/components/affect/card";
import { TextField } from "@/components/affect/text-field";
import { Button } from "@/components/affect/button";
import { ButtonLink } from "@/components/affect/button-link";
import { apiRequest, authStateFor, errorText, HttpError } from "@/components/api-client";
import { BrandMark } from "@/components/icons";

type View = "loading" | "login" | "invited" | "ready" | "forbidden" | "setup" | "error";

export default function LoginPage() {
  const [view, setView] = useState<View>("loading");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    controllerRef.current = controller;
    const invited = new URLSearchParams(window.location.search).get("invited") === "1";
    void apiRequest<SessionResponse>("/auth/session", { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setEmail(data.user.email ?? "");
      setView(invited ? "invited" : "ready");
    }).catch(error => {
      if (controller.signal.aborted) return;
      const state = authStateFor(error);
      setView(state === "forbidden" ? "forbidden" : state === "setup" ? "setup" : state === "login" ? "login" : "error");
      if (state !== "login") setMessage(errorText(error));
      if (invited && state === "login") setMessage("Sesi undangan tidak tersedia atau sudah berakhir. Hubungi operator untuk undangan baru.");
    });
    return () => { controller.abort(); controllerRef.current = null; };
  }, []);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;
    const input = loginSchema.safeParse({ email: email.trim(), password });
    if (!input.success) { setMessage("Masukkan email valid dan password akun undangan."); return; }
    busyRef.current = true;
    setBusy(true);
    setMessage("");
    try {
      await apiRequest<SessionResponse>("/auth/login", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input.data),
        signal: controllerRef.current?.signal,
      });
      setPassword("");
      window.location.assign("/");
    } catch (error) {
      if (controllerRef.current?.signal.aborted) return;
      const state = authStateFor(error);
      if (state === "forbidden" || state === "setup") setView(state);
      setMessage(error instanceof HttpError && error.status === 401 ? "Login gagal. Periksa akun atau hubungi operator." : errorText(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function handlePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busyRef.current) return;
    if (!passwordSchema.safeParse({ password: newPassword }).success || newPassword !== confirmPassword) {
      setMessage("Password baru minimal 12 karakter dan kedua isian harus sama.");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setMessage("");
    try {
      await apiRequest<{ updated: true }>("/auth/password", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: newPassword }),
        signal: controllerRef.current?.signal,
      });
      setNewPassword("");
      setConfirmPassword("");
      window.location.assign("/");
    } catch (error) {
      if (controllerRef.current?.signal.aborted) return;
      const state = authStateFor(error);
      if (state === "login" || state === "forbidden" || state === "setup") setView(state);
      setMessage(errorText(error));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <main className="auth-view min-h-screen px-[16px] py-[24px] flex flex-col justify-center bg-canvas">
      <div className="blue-texture" aria-hidden="true" />
      <Card as="section" className="panel w-full max-w-[460px] mx-auto p-[clamp(24px,4vw,36px)]" aria-labelledby="login-title">
        <div className="flex items-center justify-between gap-2 mb-[18px]">
          <div className="inline-flex items-center gap-[10px] text-[15px] text-ink">
            <BrandMark size={30} />
            <strong>Dashboard QA</strong>
          </div>
          <ThemeSelect />
        </div>
        <h1 id="login-title">
          {view === "login" ? "Masuk ke dashboard"
            : view === "invited" ? "Atur password undangan"
              : view === "ready" ? "Sesi sudah aktif"
                : view === "forbidden" ? "Akses belum diizinkan"
                  : view === "setup" ? "Konfigurasi belum siap"
                    : view === "error" ? "Sesi belum dapat diperiksa"
                      : "Memeriksa sesi…"}
        </h1>
        <p className="mt-[10px] mb-[20px] text-muted text-[13px] leading-[1.55]">
          {view === "login" ? "Gunakan akun yang diundang operator. Pendaftaran publik tidak tersedia."
            : view === "invited" ? "Buat password baru untuk akun undangan. Password hanya dikirim ke endpoint Auth aplikasi."
              : view === "ready" ? "Akunmu sudah terverifikasi. Lanjutkan ke dashboard."
                : view === "forbidden" ? "Akun ini belum aktif dalam daftar anggota. Hubungi operator."
                  : view === "setup" ? "Operator perlu mengatur Supabase dan origin aplikasi sebelum login dapat dipakai."
                    : "Data dashboard tetap tersembunyi sampai sesi terverifikasi."}
        </p>
        {message && <p className="banner banner-error" role="alert">{message}</p>}

        {view === "login" && (
          <form className="flex flex-col" onSubmit={handleLogin} noValidate>
            <label className="field-label mt-0 mb-[6px]" htmlFor="login-email">Email</label>
            <TextField id="login-email" type="email" autoComplete="username" value={email} onChange={event => setEmail(event.target.value)} required maxLength={254} />
            <label className="field-label mt-[14px] mb-[6px]" htmlFor="login-password">Password</label>
            <TextField id="login-password" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
            <p className="mt-[10px] mb-0 text-muted text-[12px] leading-[1.5]">Belum punya password? Minta tautan undangan ke operator. Pendaftaran mandiri tidak tersedia.</p>
            <Button size="lg" className="mt-[18px] w-full" type="submit" disabled={busy}>{busy ? "Memeriksa akun…" : "Masuk"}</Button>
          </form>
        )}

        {view === "invited" && (
          <form className="flex flex-col" onSubmit={handlePassword} noValidate>
            {email && <p className="mt-0 mb-[12px] text-muted text-[13px]">Akun: {email}</p>}
            <label className="field-label mt-0 mb-[6px]" htmlFor="new-password">Password baru</label>
            <TextField id="new-password" type="password" autoComplete="new-password" value={newPassword} onChange={event => setNewPassword(event.target.value)} required minLength={12} />
            <label className="field-label mt-[14px] mb-[6px]" htmlFor="confirm-password">Ulangi password baru</label>
            <TextField id="confirm-password" type="password" autoComplete="new-password" value={confirmPassword} onChange={event => setConfirmPassword(event.target.value)} required minLength={12} />
            <p className="mt-[10px] mb-0 text-muted text-[12px] leading-[1.5]">Minimal 12 karakter; kebijakan Supabase dapat mensyaratkan lebih.</p>
            <Button size="lg" className="mt-[18px] w-full" type="submit" disabled={busy}>{busy ? "Menyimpan…" : "Simpan password"}</Button>
          </form>
        )}

        <div className="actions mt-[18px]">
          {view === "ready" && <ButtonLink size="lg" reload href="/">Buka dashboard</ButtonLink>}
          {view === "error" && <Button variant="secondary" size="lg" type="button" onClick={() => window.location.reload()}>Coba periksa lagi</Button>}
          {(view === "forbidden" || view === "setup") && <ButtonLink variant="secondary" size="lg" reload href="/">Periksa sesi</ButtonLink>}
        </div>
        <p className="mt-[10px] mb-0 text-muted text-[12px] leading-[1.5]">Akses internal untuk alur Generate Test Case dan Automation Testing.</p>
      </Card>
    </main>
  );
}
