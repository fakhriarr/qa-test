import { LOGIN_GATED_COPY, type RunMode } from "@/components/bug-hunt-policy";
import { StatusChip } from "@/components/ui";

export function LoginGatedNote() {
  return <p className="help" data-testid="login-gated-note">{LOGIN_GATED_COPY}</p>;
}

export function ModeBadge({ mode }: { mode: RunMode }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-[8px]">
      <StatusChip tone={mode.kind === "dummy_submit" ? "active" : "neutral"}>{mode.label}</StatusChip>
      {mode.reason && <span className="text-[12px] text-muted">{mode.reason}</span>}
    </span>
  );
}
