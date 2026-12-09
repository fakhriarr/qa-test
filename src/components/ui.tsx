import type { ReactNode } from "react";
import { buildRealSparklinePoints } from "@/components/dashboard-metrics";
import { IconAlert, IconCheck, IconClock, IconSparkles } from "@/components/icons";

export type Tone = "neutral" | "info" | "active" | "done" | "problem";
export type KpiVariant = "progress" | "pending" | "finished" | "blocked";

export function StatusChip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`chip chip-${tone}`}>{children}</span>;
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
  const spark = buildRealSparklinePoints(loading ? [] : (timestamps ?? []));
  const strokeColor =
    variant === "progress" ? "#EA580C"
      : variant === "pending" ? "#7C3AED"
        : variant === "finished" ? "#0D9488"
          : "#DC2626";

  const icon =
    variant === "progress" ? <IconClock size={13} />
      : variant === "pending" ? <IconSparkles size={13} />
        : variant === "finished" ? <IconCheck size={13} />
          : <IconAlert size={13} />;

  const iconBg =
    variant === "progress" ? "bg-progress-solid"
      : variant === "pending" ? "bg-pending-solid"
        : variant === "finished" ? "bg-done-solid"
          : "bg-danger-solid";

  const shareColor = variant === "blocked" ? "text-danger-text" : "text-done-text";

  return (
    <article className="bg-surface border border-border rounded-lg px-[20px] py-[18px] flex flex-col gap-[14px] shadow-xs transition-[border-color,box-shadow] duration-150 hover:border-border-strong hover:shadow-sm">
      <div className="flex items-center gap-[9px]">
        <span className={`w-[24px] h-[24px] rounded-full text-white grid place-items-center flex-none ${iconBg}`} aria-hidden="true">{icon}</span>
        <span className="text-[0.84rem] font-medium text-muted">{label}</span>
      </div>
      <div className="flex items-end justify-between gap-[12px]">
        <div className="flex flex-col gap-[5px] min-w-0">
          <strong className="text-[1.75rem] font-semibold tracking-[-0.03em] leading-[1.1] text-ink tabular-nums">{loading ? "—" : value}</strong>
          <div className="flex items-baseline gap-[6px] flex-wrap text-[0.76rem]">
            <span className={`font-semibold tabular-nums ${shareColor}`}>{loading ? "Memuat…" : sublabel}</span>
            {!loading && detail && <span className="text-muted">{detail}</span>}
          </div>
        </div>
        <svg
          className="flex-none block"
          width="84"
          height="32"
          viewBox="0 0 84 32"
          fill="none"
          aria-hidden="true"
        >
          <polyline
            points={spark.points}
            fill="none"
            stroke={strokeColor}
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            opacity={spark.hasData ? 0.9 : 0.3}
          />
        </svg>
      </div>
    </article>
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
