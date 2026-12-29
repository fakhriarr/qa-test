import { useId, type ReactNode } from "react";
import { Badge, type BadgeTone } from "@/components/affect/badge";
import { Card } from "@/components/affect/card";
import { Skeleton } from "@/components/affect/skeleton";
import { buildRealSparklinePoints } from "@/components/dashboard-metrics";
import { IconAlert, IconCheck, IconClock, IconSparkles } from "@/components/icons";

export type Tone = "neutral" | "info" | "active" | "done" | "problem";
export type KpiVariant = "progress" | "pending" | "finished" | "blocked";

const badgeTones: Record<Tone, BadgeTone> = {
  neutral: "neutral", info: "info", active: "info", done: "success", problem: "danger",
};

/** affectUI Badge for this app's status tones; the dot pulses while work is running. */
export function StatusChip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <Badge tone={badgeTones[tone]} size="md" dot live={tone === "active"}>{children}</Badge>;
}

export function KpiCard({
  label,
  value,
  sublabel,
  detail,
  variant,
  timestamps,
  loading = false,
}: {
  label: string;
  value: number;
  sublabel: string;
  detail?: string;
  variant: KpiVariant;
  timestamps?: ReadonlyArray<string | null | undefined>;
  loading?: boolean;
}) {
  const gradientId = useId();
  const spark = buildRealSparklinePoints(loading ? [] : (timestamps ?? []), 84, 32);
  const strokeColor = {
    progress: "var(--color-progress-solid)",
    pending: "var(--color-pending-solid)",
    finished: "var(--color-done-solid)",
    blocked: "var(--color-danger-solid)",
  }[variant];

  const icon =
    variant === "progress" ? <IconClock size={13} />
      : variant === "pending" ? <IconSparkles size={13} />
        : variant === "finished" ? <IconCheck size={13} />
          : <IconAlert size={13} />;

  const shareColor = variant === "blocked" ? "text-danger-text" : "text-done-text";

  return (
    <Card as="article" className="metric-card">
      <div className="flex items-center gap-[9px] max-md:gap-1.5">
        <span
          className="w-[24px] h-[24px] rounded-full border border-current/50 bg-current/10 grid place-items-center flex-none"
          style={{ color: strokeColor }}
          aria-hidden="true"
        >
          {icon}
        </span>
        <span className="text-[13px] font-medium text-muted max-md:text-[12px] max-md:leading-4">{label}</span>
      </div>
      <div className="flex items-end justify-between gap-[12px]">
        <div className="flex flex-col gap-[5px] min-w-0">
          <strong className="text-[32px] font-medium tracking-[-0.045em] leading-[1.1] text-ink tabular-nums">{loading ? <Skeleton width={44} height={24} line /> : value}</strong>
          <div className="flex items-baseline gap-[6px] flex-wrap text-[12px]">
            <span className={`font-medium tabular-nums ${shareColor}`}>{loading ? "Memuat…" : sublabel}</span>
            {!loading && detail && <span className="text-muted">{detail}</span>}
          </div>
        </div>
        <svg
          className="flex-none block max-w-[38%] max-[600px]:hidden"
          width="84"
          height="32"
          viewBox="0 0 84 32"
          fill="none"
          aria-hidden="true"
        >
          {spark.hasData && (
            <>
              <defs>
                <linearGradient id={gradientId} x1="0%" y1="0%" x2="0%" y2="100%">
                  <stop offset="0%" stopColor={strokeColor} stopOpacity={0.24} />
                  <stop offset="100%" stopColor={strokeColor} stopOpacity={0} />
                </linearGradient>
              </defs>
              <path d={spark.areaPath} fill={`url(#${gradientId})`} />
            </>
          )}
          <path
            d={spark.linePath}
            fill="none"
            stroke={strokeColor}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={spark.hasData ? 0.9 : 0.3}
          />
        </svg>
      </div>
    </Card>
  );
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("id-ID", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

export function shortId(value: string): string {
  return value.slice(0, 8);
}
