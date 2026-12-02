import type { Metadata } from "next";
import "./globals.css";
import { DashboardSessionProvider } from "@/components/session-gate";

export const metadata: Metadata = {
  title: "Dashboard QA | Generate Test Case & Automation Testing",
  description: "Dashboard QA internal untuk alur generate test case dan automation testing milik akun aktif.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="id">
      <body>
        <DashboardSessionProvider>{children}</DashboardSessionProvider>
      </body>
    </html>
  );
}
