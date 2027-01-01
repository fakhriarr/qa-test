import "./only";
import { AsyncLocalStorage } from "node:async_hooks";

const stages = ["auth", "membership", "db", "storage", "parse"] as const;
type Stage = (typeof stages)[number];
const timings = new AsyncLocalStorage<Record<Stage, number>>();

export function withServerTiming(
  handler: (request: Request) => Promise<Response>,
  matches: (pathname: string) => boolean,
) {
  return async (request: Request): Promise<Response> => {
    if (!matches(new URL(request.url).pathname)) return handler(request);
    const start = performance.now();
    const metrics = { auth: 0, membership: 0, db: 0, storage: 0, parse: 0 };
    const response = await timings.run(metrics, () => handler(request));
    // Parallel operations contribute their individual durations. Total is wall time.
    const values = stages.map(stage => `${stage};dur=${metrics[stage].toFixed(2)}`);
    values.push(`total;dur=${(performance.now() - start).toFixed(2)}`);
    response.headers.set("Server-Timing", values.join(", "));
    return response;
  };
}

export async function timeStage<T>(stage: Stage, action: () => T | PromiseLike<T>): Promise<T> {
  const metrics = timings.getStore();
  if (!metrics) return action();
  const start = performance.now();
  try {
    return await action();
  } finally {
    metrics[stage] += performance.now() - start;
  }
}

// SDK fetch resolves when upstream headers arrive. No URL, headers or query values are recorded.
export const timedSupabaseFetch: typeof fetch = (input, init) => {
  if (!timings.getStore()) return fetch(input, init);
  const path = new URL(input instanceof Request ? input.url : input).pathname;
  if (path.startsWith("/auth/v1/")) return timeStage("auth", () => fetch(input, init));
  if (path === "/rest/v1/qa_members") return timeStage("membership", () => fetch(input, init));
  if (path.startsWith("/rest/v1/")) return timeStage("db", () => fetch(input, init));
  if (path.startsWith("/storage/v1/")) return timeStage("storage", () => fetch(input, init));
  return fetch(input, init);
};
