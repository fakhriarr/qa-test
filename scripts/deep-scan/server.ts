import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import { chromium } from "playwright-core";
import { z } from "zod";
import { scanRequest } from "../../src/contracts/hunt-scan";
import { Rejected, type ScanJobs } from "./jobs";

export const launchBrowser = (executablePath?: string) => chromium.launch({
  ...(executablePath ? { executablePath } : { channel: "chrome" }), headless: true, chromiumSandbox: true,
  // Second barrier behind the request interception: a dead proxy and no DNS, so nothing can leave Chrome itself.
  proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" },
  args: ["--host-resolver-rules=MAP * ~NOTFOUND", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-background-networking", "--disable-extensions", "--disable-breakpad"],
});

const legacyRequest = z.strictObject({ url: z.url() });

/** Never logs: neither requests nor errors, because both can carry what the user typed. */
export function createWorkerServer(jobs: Pick<ScanJobs, "execute" | "peek">, secret: string, tls?: { key: Buffer; cert: Buffer }) {
  // Byte-identical retries (same signature) within 65 s get the stored answer instead of a second execution.
  const recent = new Map<string, { at: number; body: string }>();
  const replayTtl = 65_000;
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", "application/json");
    try {
      if (req.method === "GET" && req.url === "/healthz") return void res.end(JSON.stringify({ ok: true }));
      if (req.method !== "POST" || req.url !== "/v1/deep-scan" ||
          !/^application\/json\s*(?:;.*)?$/i.test(String(req.headers["content-type"] ?? ""))) throw new Rejected(404);
      const ts = String(req.headers["x-qa-deepscan-timestamp"] ?? "");
      const sig = String(req.headers["x-qa-deepscan-signature"] ?? "");
      if (!/^\d{10}$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > 30 || !/^sha256=[0-9a-f]{64}$/.test(sig)) throw new Rejected(401);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > 8192) throw new Rejected(413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const digest = createHmac("sha256", secret).update(ts + "." + raw).digest();
      if (!timingSafeEqual(digest, Buffer.from(sig.slice(7), "hex"))) throw new Rejected(401);
      const json: unknown = JSON.parse(raw);
      const legacy = legacyRequest.safeParse(json);
      if (legacy.success) {
        const result = await jobs.peek(legacy.data.url);
        if (!result) throw new Rejected(422);
        return void res.end(JSON.stringify(result));
      }
      const input = scanRequest.parse(json);
      if (input.command.action !== "poll") {
        const cached = recent.get(sig);
        if (cached && Date.now() - cached.at < replayTtl) return void res.end(cached.body);
      }
      const body = JSON.stringify(await jobs.execute(input));
      if (input.command.action !== "poll") {
        recent.set(sig, { at: Date.now(), body });
        if (recent.size > 500) for (const [key, value] of recent) if (Date.now() - value.at >= replayTtl) recent.delete(key);
      }
      res.end(body);
    } catch (error) {
      res.statusCode = error instanceof Rejected ? error.status : 400;
      res.end("{}");
    }
  };
  const options = { requestTimeout: 30_000, headersTimeout: 5000 };
  return tls ? createHttps({ ...options, ...tls }, handler) : createHttp(options, handler);
}
