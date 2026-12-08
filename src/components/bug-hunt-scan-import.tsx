import { useEffect, useState } from "react";

// React 19 replaces a javascript: href with its security-precaution Error string, which would
// save a broken bookmark ("React has blocked a javascript: URL..."). Render the drag-link
// anchor as raw HTML so its href survives and the bookmark bar receives a real bookmarklet.
const attributeSafe = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function ScanImportHint({ href }: { href: string }) {
  return (
    <p className="help m-0 flex-[1_1_260px]">
      Target dengan Cloudflare atau cek bot? Buka halaman target di browser laptop, lalu seret{" "}
      <span dangerouslySetInnerHTML={{ __html: `<a draggable href="${attributeSafe(href)}">QA Scan Import</a>` }} />
      {" "}ke bookmark bar. Klik tombol itu di halaman target, lalu tekan Scan lagi di dashboard.
    </p>
  );
}

// The bookmark href needs the live origin, so it only exists after hydration.
export function useBookmarkletHref(): string | null {
  const [href, setHref] = useState<string | null>(null);
  useEffect(() => {
    const source = window.location.origin + "/api/v1/scan-import";
    setHref("javascript:void((function(){var s=document.createElement('script');s.src='" + source + "';document.body.appendChild(s)})())");
  }, []);
  return href;
}