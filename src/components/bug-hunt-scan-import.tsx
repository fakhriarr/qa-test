export function ScanImportHint({ href }: { href: string }) {
  return (
    <p className="help m-0 flex-[1_1_260px]">
      Target dengan Cloudflare atau cek bot? Buka halaman target di browser laptop, lalu seret{" "}
      <a href={href} draggable>QA Scan Import</a>{" "}
      ke bookmark bar. Klik tombol itu di halaman target, lalu tekan Scan lagi di dashboard.
    </p>
  );
}