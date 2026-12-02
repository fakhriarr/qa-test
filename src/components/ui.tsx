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

  return (
    <article className={`kpi-card kpi-${variant}`}>
      <div className="kpi-head">
        <span className="kpi-icon" aria-hidden="true">{icon}</span>
        <span className="kpi-label">{label}</span>
      </div>
      <div className="kpi-body">
        <div className="kpi-values">
          <strong className="kpi-number">{loading ? "—" : value}</strong>
          <div className="kpi-sub">
            <span className="kpi-share">{loading ? "Memuat…" : sublabel}</span>
            {!loading && detail && <span className="kpi-detail">{detail}</span>}
          </div>
        </div>
        <svg
          className="kpi-sparkline"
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
