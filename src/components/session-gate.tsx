"use client";

import { ThemeSelect } from "@/components/theme-select";
import { createContext, useContext, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { SessionResponse, SessionUser } from "@/contracts";
import { Card } from "@/components/affect/card";
import { ButtonLink } from "@/components/affect/button-link";
import { Button } from "@/components/affect/button";
import { apiRequest, authStateFor, errorText, HttpError } from "@/components/api-client";
import { BrandMark } from "@/components/icons";

type View = "loading" | "ready" | "signingOut" | "login" | "forbidden" | "setup" | "error";

export type SessionContext = {
  user: SessionUser;
  signal: AbortSignal;
  onAuthFailure: (error: unknown, fromGate?: boolean) => boolean;
  onLogout: () => void;
};

type SessionData = { user: SessionUser };
type SessionState = Pick<SessionContext, "signal" | "onAuthFailure" | "onLogout"> & {
  user: SessionUser | null;
  view: View;
  notice: string;
  acceptUser: (user: SessionUser) => void;
  retry: () => void;
};

const DashboardSession = createContext<SessionState | null>(null);
const getSession = (signal: AbortSignal): Promise<SessionData> => apiRequest<SessionResponse>("/auth/session", { signal });
const currentSession = (user: SessionUser): SessionData => ({ user });

export default function SessionGate({ children }: { children: (context: SessionContext) => ReactNode }) {
  return <BootstrapSessionGate load={getSession} reuseSession={currentSession}>{context => children(context)}</BootstrapSessionGate>;
}

export function BootstrapSessionGate<T extends SessionData>({ load, children, pending, reuseSession }: {
  load: (signal: AbortSignal) => Promise<T>;
  children: (context: SessionContext, data: T) => ReactNode;
  pending?: (error: unknown, retry: () => void) => ReactNode;
  reuseSession?: (user: SessionUser) => T;
}) {
  const session = useContext(DashboardSession);
  const signal = session?.signal;
  const acceptUser = session?.acceptUser;
  const onAuthFailure = session?.onAuthFailure;
  const allowed = session?.view === "loading" || session?.view === "ready";
  const [cached] = useState(() => session?.user && reuseSession
    ? { data: reuseSession(session.user), signal: session.signal } : null);
  const cachedData = cached?.signal === signal ? cached?.data : undefined;
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ data?: T; signal: AbortSignal; error?: unknown } | null>(null);

  useEffect(() => {
    if (!allowed || !signal || signal.aborted) return;
    const controller = new AbortController();
    const pageSignal = AbortSignal.any([controller.signal, signal]);
    if (cachedData) {
      setLoaded({ data: cachedData, signal: pageSignal });
    } else {
      void load(pageSignal).then(data => {
        if (pageSignal.aborted) return;
        acceptUser?.(data.user);
        setLoaded({ data, signal: pageSignal });
      }).catch(error => {
        if (!pageSignal.aborted && !onAuthFailure?.(error, true)) setLoaded({ error, signal: pageSignal });
      });
    }
    return () => controller.abort();
  }, [acceptUser, allowed, attempt, cachedData, load, onAuthFailure, signal]);

  if (!session) return null;
  if (!allowed) return <SessionScreen view={session.view} notice={session.notice} retry={session.retry} />;
  const active = loaded && !loaded.signal.aborted ? loaded : null;
  const data = active?.data;
  if (active && data && data.user.id === session.user?.id) {
    return <>{children({ user: session.user, signal: active.signal, onAuthFailure: session.onAuthFailure, onLogout: session.onLogout }, data)}</>;
  }
  const retry = () => { setLoaded(null); setAttempt(value => value + 1); };
  if (pending) return <>{pending(active?.error, retry)}</>;
  return <SessionScreen view={active?.error ? "error" : "loading"} notice={active?.error ? errorText(active.error) : ""} retry={retry} />;
}

export function DashboardSessionProvider({ children }: { children: ReactNode }) {
  const [view, setView] = useState<View>("loading");
  const [user, setUser] = useState<SessionUser | null>(null);
  const [notice, setNotice] = useState("");
  const [controller, setController] = useState(() => new AbortController());

  const acceptUser = useCallback((user: SessionUser) => {
    setUser(user);
    setNotice("");
    setView("ready");
  }, []);

  const onAuthFailure = useCallback((error: unknown, fromGate = false) => {
    if (controller.signal.aborted) return true;
    const next = fromGate && error instanceof HttpError && error.status === 403 ? "forbidden" : authStateFor(error);
    if (!next) return false;
    controller.abort();
    setUser(null);
    setNotice(errorText(error));
    setView(next);
    if (next === "login") window.location.replace("/login");
    return true;
  }, [controller]);

  const onLogout = useCallback(async () => {
    controller.abort();
    setUser(null);
    setView("signingOut");
    setNotice("Menutup sesi…");
    try {
      await apiRequest<{ signedOut: true }>("/auth/logout", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
      setView("login");
      setNotice("Sesi ditutup. Silakan masuk kembali.");
      window.location.replace("/login");
    } catch (error) {
      setView("error");
      setNotice(`Logout belum dapat dikonfirmasi. ${errorText(error)}`);
    }
  }, [controller]);

  const retry = () => {
    controller.abort();
    setController(new AbortController());
    setUser(null);
    setNotice("");
    setView("loading");
  };

  return <DashboardSession.Provider value={{ user, view, signal: controller.signal, notice, acceptUser, onAuthFailure, onLogout, retry }}>
    {children}
  </DashboardSession.Provider>;
}

function SessionScreen({ view, notice, retry }: { view: View; notice: string; retry: () => void }) {
  const loading = view === "loading" || view === "signingOut";
  const title = loading ? (view === "signingOut" ? "Menutup sesi…" : "Memeriksa sesi…")
    : view === "login" ? "Sesi diperlukan"
      : view === "forbidden" ? "Akses belum diizinkan"
        : view === "setup" ? "Konfigurasi belum siap"
          : "Sesi belum dapat diperiksa";

  const description = view === "login" ? "Masuk dengan akun internal yang diundang operator untuk membuka Dashboard QA."
    : view === "forbidden" ? "Akun ini belum aktif dalam daftar anggota Dashboard QA. Hubungi operator."
      : view === "setup" ? "Aplikasi memerlukan konfigurasi Supabase dan origin yang valid dari operator."
        : view === "error" ? "Tidak ada data permintaan yang ditampilkan sampai sesi terverifikasi."
          : "Menunggu respons layanan autentikasi.";

  return (
    <main className="auth-view bg-canvas min-h-screen px-[16px] py-[24px] flex flex-col justify-center">
      <div className="blue-texture" aria-hidden="true" />
      <Card
        as="section"
        className={`panel w-full max-w-[460px] mx-auto p-[clamp(24px,4vw,36px)] ${loading ? "text-center" : ""}`}
        style={loading ? { boxShadow: "none" } : undefined}
        aria-labelledby="auth-title"
      >
        <div className="flex items-center justify-between gap-2 mb-[8px]">
          <div className="inline-flex items-center gap-[10px] text-[15px] text-ink">
            <BrandMark size={36} />
          </div>
          <ThemeSelect />
        </div>
        <h1 className="font-medium" id="auth-title">{title}</h1>
        <p className="mt-[12px] mb-[20px] text-muted text-[13px] leading-[1.55]">{description}</p>
        {notice && <p className="banner banner-error" role="alert">{notice}</p>}
        <div className="actions">
          {view === "login" && <ButtonLink size="lg" reload href="/login">Ke halaman masuk</ButtonLink>}
          {!loading && <Button type="button" variant="secondary" size="lg" onClick={retry}>Periksa sesi lagi</Button>}
        </div>
      </Card>
    </main>
  );
}
