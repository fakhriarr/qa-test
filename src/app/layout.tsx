import type { Metadata } from "next";
import { Mona_Sans } from "next/font/google";
import Script from "next/script";
import "./globals.css";
import { DashboardSessionProvider } from "@/components/session-gate";

const monaSans = Mona_Sans({ subsets: ["latin"], variable: "--font-mona-sans" });

export const metadata: Metadata = {
  title: "Dashboard QA | Generate Test Case & Automation Testing",
  description: "Dashboard QA internal untuk alur generate test case dan automation testing milik akun aktif.",
};

// Set affectUI's theme before hydration so a saved choice also applies on first paint.
const themeScript = `
  (() => {
    const root = document.documentElement;
    let choice;
    try { choice = localStorage.getItem("qa-theme"); } catch {}
    if (choice !== "dark" && choice !== "light") choice = "system";
    root.dataset.preference = choice;
    root.dataset.theme = choice === "system"
      ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")
      : choice;
  })();
`;

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="id" className={monaSans.variable} suppressHydrationWarning>
      <body>
        <Script id="qa-theme" strategy="beforeInteractive">{themeScript}</Script>
        <DashboardSessionProvider>{children}</DashboardSessionProvider>
      </body>
    </html>
  );
}
