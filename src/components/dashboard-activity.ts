import type { Job } from "@/contracts";
import type { BugHuntRunSummary } from "@/contracts/bug-hunt";
import { runListFields, type ListedHuntRun } from "@/components/bug-hunt-client";
import { historyStatusLabel, historyStatusTone } from "@/components/bug-hunt-scope";
import { shortId, type Tone } from "@/components/ui";

export type UnifiedRow = {
  key: string;
  href: string;
  flow: "generate" | "automation" | "bug_hunt";
  flowLabel: string;
  title: string;
  subtitle: string;
  statusLabel: string;
  tone: Tone;
  bucket: "active" | "not_started" | "done" | "problem";
  actionLabel: string;
  updatedAt: string;
  tags: string[];
};

export function bugHuntToRow(run: BugHuntRunSummary | ListedHuntRun): UnifiedRow {
  const tone = historyStatusTone[run.status];
  const { startUrl, environmentId, targetCount } = runListFields(run);
  return {
    key: `bug-hunt-${run.runId}`,
    href: `/bug-hunt?runId=${encodeURIComponent(run.runId)}`,
    flow: "bug_hunt",
    flowLabel: "Bug Hunt",
    title: startUrl,
    subtitle: `${environmentId} · ${targetCount} target`,
    statusLabel: historyStatusLabel[run.status],
    tone,
    bucket: tone === "neutral" ? "not_started" : tone === "done" || tone === "problem" ? tone : "active",
    actionLabel: "Buka detail",
    updatedAt: run.updatedAt,
    tags: [`#${shortId(run.runId)}`],
  };
}

export function jobToRow(job: Job): UnifiedRow {
  const base = {
    key: `job-${job.jobId}`,
    href: `/job/${job.jobId}`,
    flow: "generate" as const,
    flowLabel: "Generate Test Case",
    title: job.targetUrl,
    updatedAt: job.updatedAt,
    tags: [`#${shortId(job.jobId)}`],
  };
  if (job.deliveryStatus === "not_sent") {
    return {
      ...base,
      subtitle: "Siap dikirim ke agent QA",
      statusLabel: "Belum dikirim",
      tone: "neutral",
      bucket: "not_started",
      actionLabel: "Buka & kirim",
    };
  }
  if (job.deliveryStatus === "sending") {
    return {
      ...base,
      subtitle: "Pengiriman sedang diproses",
      statusLabel: "Mengirim",
      tone: "info",
      bucket: "active",
      actionLabel: "Lihat status",
    };
  }
  if (job.deliveryStatus === "failed") {
    return {
      ...base,
      subtitle: job.lastError?.message ?? "Pengiriman gagal; cek detail untuk kirim ulang",
      statusLabel: "Gagal kirim",
      tone: "problem",
      bucket: "problem",
      actionLabel: "Periksa",
    };
  }
  if (job.deliveryStatus === "unknown") {
    return {
      ...base,
      subtitle: "Status pengiriman belum pasti; periksa sebelum kirim ulang",
      statusLabel: "Belum pasti",
      tone: "problem",
      bucket: "problem",
      actionLabel: "Periksa",
    };
  }
  if (job.executionStatus === "succeeded") {
    return {
      ...base,
      subtitle: "Dokumen hasil tersedia untuk diunduh",
      statusLabel: "Selesai",
      tone: "done",
      bucket: "done",
      actionLabel: "Lihat hasil",
    };
  }
  if (job.executionStatus === "failed") {
    return {
      ...base,
      subtitle: job.lastError?.message ?? "Eksekusi tidak selesai",
      statusLabel: "Gagal",
      tone: "problem",
      bucket: "problem",
      actionLabel: "Lihat hasil",
    };
  }
  if (job.executionStatus === "running") {
    return {
      ...base,
      subtitle: "Agent QA sedang memproses permintaan",
      statusLabel: "Berjalan",
      tone: "active",
      bucket: "active",
      actionLabel: "Pantau",
    };
  }
  return {
    ...base,
    subtitle: "Diterima agent QA; menunggu eksekusi",
    statusLabel: "Diterima QA",
    tone: "info",
    bucket: "active",
    actionLabel: "Lihat status",
  };
}
