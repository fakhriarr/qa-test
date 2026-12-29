import { readFileSync } from "node:fs";
import { ScanJobs } from "./jobs";
import { createWorkerServer, launchBrowser } from "./server";

class Setup extends Error {}
const env = (name: string) => process.env[name]?.trim() || undefined;

async function main() {
  const secret = env("QA_DEEP_SCAN_SECRET") ?? "";
  if (secret.length < 32) throw new Setup("QA_DEEP_SCAN_SECRET wajib diisi, minimal 32 karakter.");
  // Any of these would write requests or typed values to a log.
  const loud = ["DEBUG", "PWDEBUG", "NODE_DEBUG", "SSLKEYLOGFILE"].filter(env);
  if (loud.length) throw new Setup("Matikan variabel log ini dulu: " + loud.join(", "));
  if (env("NODE_TLS_REJECT_UNAUTHORIZED") === "0") throw new Setup("Verifikasi TLS tidak boleh dimatikan.");
  const key = env("QA_SCAN_TLS_KEY"), cert = env("QA_SCAN_TLS_CERT");
  if (!key !== !cert) throw new Setup("Isi QA_SCAN_TLS_KEY dan QA_SCAN_TLS_CERT bersamaan, atau kosongkan keduanya.");
  const port = Number(env("QA_SCAN_PORT") ?? 9443);

  const browser = await launchBrowser(env("QA_SCAN_CHROME_PATH")).catch(() => { throw new Setup("Google Chrome tidak dapat dijalankan."); });
  const jobs = new ScanJobs(browser);
  const server = createWorkerServer(jobs, secret, key && cert ? { key: readFileSync(key), cert: readFileSync(cert) } : undefined);
  // Loopback only. Put an authenticated tunnel or reverse proxy in front for remote use.
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`Worker Deep Scan siap di ${key ? "https" : "http"}://127.0.0.1:${port}\n`);
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, async () => {
    server.close();
    await jobs.shutdown();
    await browser.close();
  });
}

main().catch(error => {
  process.stderr.write("Worker gagal dijalankan. " + (error instanceof Setup ? error.message : "Periksa konfigurasi lokal.") + "\n");
  process.exit(1);
});
