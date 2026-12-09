import Link from "next/link";
import type { UnifiedRow } from "@/components/dashboard-activity";
import { IconBolt, IconDocument } from "@/components/icons";
import { formatDateTime, StatusChip } from "@/components/ui";

export default function DashboardActivityTable({ rows, caption, showFlow = false }: {
  rows: UnifiedRow[];
  caption: string;
  showFlow?: boolean;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="data-table">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Target / Dokumen</th>
            {showFlow && <th scope="col">Alur</th>}
            <th scope="col">Diperbarui</th>
            <th scope="col">Status</th>
            <th scope="col"><span className="visually-hidden">Tindakan</span></th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.key}>
              <td data-label="Target / Dokumen">
                <div className="flex items-center gap-[12px] min-w-0">
                  <span
                    className={`w-[34px] h-[34px] rounded-[9px] grid place-items-center flex-none ${row.flow === "generate" ? "bg-brand-soft text-brand" : "bg-done-soft text-done-text"}`}
                    aria-hidden="true"
                  >
                    {row.flow === "generate" ? <IconDocument size={16} /> : <IconBolt size={16} />}
                  </span>
                  <div className="flex flex-col gap-[2px] min-w-0">
                    <span className="font-semibold text-ink break-words mono">{row.title}</span>
                    <span className="text-[0.77rem] text-muted">{row.subtitle}</span>
                  </div>
                </div>
              </td>
              {showFlow && (
                <td data-label="Alur" className="text-ink-secondary whitespace-nowrap font-medium">{row.flowLabel}</td>
              )}
              <td data-label="Diperbarui" className="text-muted text-[0.8rem] whitespace-nowrap tabular-nums">
                {formatDateTime(row.updatedAt)}
              </td>
              <td data-label="Status">
                <StatusChip tone={row.tone}>{row.statusLabel}</StatusChip>
              </td>
              <td data-label="Tindakan" className="cell-action text-right whitespace-nowrap">
                <Link className="button button-quiet button-sm" href={row.href}>
                  {row.actionLabel}
                </Link>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
