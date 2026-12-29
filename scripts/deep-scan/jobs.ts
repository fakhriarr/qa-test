import type { Browser } from "playwright-core";
import type { ScanRequest, ScanUpdate } from "../../src/contracts/hunt-scan";
import { bugHuntPublicUrl } from "../../src/contracts/bug-hunt";
import type { DeepScanResult } from "../../src/server/discovery";
import { Crawl, limits, type Limits } from "./crawl";
import { publicConnection, readable } from "./transport";

export class Rejected extends Error {
  constructor(readonly status: number) { super("Scan unavailable"); }
}
type Job = { crawl: Crawl; touched: number };
type Options = { connect?: typeof publicConnection; limits?: Partial<Limits>; idle?: number };

export class ScanJobs {
  private readonly jobs = new Map<string, Job>();
  private opening = 0;
  private readonly watch: ReturnType<typeof setInterval>;
  private readonly connect: typeof publicConnection;
  private readonly max: Limits;

  constructor(private browser: Browser, { connect = publicConnection, limits: custom, idle = 90_000 }: Options = {}) {
    this.connect = connect;
    this.max = { ...limits, ...custom };
    // A closed dashboard tab stops polling. Its session must not outlive it.
    this.watch = setInterval(() => {
      for (const [id, { crawl, touched }] of this.jobs) {
        if (Date.now() - touched < idle) continue;
        if (crawl.closed) this.jobs.delete(id);
        else void crawl.end("idle");
      }
    }, Math.min(idle, 5000));
    this.watch.unref();
  }

  private async open(input: ScanRequest, max: Limits) {
    if (this.opening + [...this.jobs.values()].filter(job => !job.crawl.closed).length >= 8) throw new Rejected(429);
    if (!bugHuntPublicUrl.safeParse(input.url).success || !readable(new URL(input.url))) throw new Rejected(403);
    this.opening++;
    try {
      const connection = await this.connect(new URL(input.url).origin, AbortSignal.timeout(5000)).catch(() => { throw new Rejected(422); });
      const context = await this.browser.newContext({ serviceWorkers: "block", acceptDownloads: false, permissions: [], locale: "id-ID" });
      return new Crawl(input, context, connection, max);
    } finally {
      this.opening--;
    }
  }

  async execute(input: ScanRequest): Promise<ScanUpdate> {
    const { command, scope, url } = input;
    const id = command.scanId;
    if (command.action === "begin") {
      const current = this.jobs.get(id);
      if (current) {
        // A retried begin (same scan, same scope/address/revision) must hand back the running state, not fail.
        if (current.crawl.input.scope !== scope || current.crawl.input.url !== url ||
            current.crawl.input.command.revision !== command.revision) throw new Rejected(409);
        current.touched = Date.now();
        return structuredClone(current.crawl.state);
      }
      for (const [other, job] of this.jobs) {
        if (job.crawl.input.scope !== scope) continue;
        this.jobs.delete(other);
        await job.crawl.end("cancelled");
      }
      const crawl = await this.open(input, this.max);
      this.jobs.set(id, { crawl, touched: Date.now() });
      void crawl.start().catch(() => crawl.end("failed"));
      return structuredClone(crawl.state);
    }
    const job = this.jobs.get(id);
    if (!job || job.crawl.input.scope !== scope || job.crawl.input.url !== url ||
        job.crawl.input.command.revision !== command.revision) throw new Rejected(410);
    const { crawl } = job;
    job.touched = Date.now();
    if (command.action === "cancel") {
      await crawl.end("cancelled");
      this.jobs.delete(id);
    } else if (command.action === "finish") {
      if (!["login", "manual"].includes(crawl.state.status)) throw new Rejected(409);
      await crawl.end();
    } else if (command.action === "resume") {
      if (crawl.state.status !== "login" || !crawl.state.publicKey) throw new Rejected(409);
      void crawl.resume(command.envelope).catch(() => crawl.end("failed"));
    }
    return structuredClone(crawl.state);
  }

  async peek(url: string): Promise<DeepScanResult | null> {
    const input: ScanRequest = { scope: "0".repeat(64), url, command: { action: "begin", scanId: crypto.randomUUID(), revision: 1 } };
    return (await this.open(input, { ...this.max, duration: 20_000 })).peek();
  }

  async shutdown() {
    clearInterval(this.watch);
    await Promise.allSettled([...this.jobs.values()].map(job => job.crawl.end("cancelled")));
    this.jobs.clear();
  }
}
