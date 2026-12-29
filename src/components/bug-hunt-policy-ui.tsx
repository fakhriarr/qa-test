import { Switch } from "@/components/affect/switch";
import { DUMMY_SUBMIT_RULES, LOGIN_GATED_COPY, type DummyGate, type RunMode } from "@/components/bug-hunt-policy";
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

const originLabel = { idle: "", checking: "Memeriksa origin…", verified_staging: "Origin staging terverifikasi",
  unverified: "Origin belum terverifikasi", error: "Origin tidak dapat diperiksa" } as const;

export function DummySubmitOption({ gate, checked, onChange }: {
  gate: DummyGate; checked: boolean; onChange: (checked: boolean) => void;
}) {
  const locked = !gate.allowed;
  return (
    <section className="field rounded-lg border border-border bg-surface-subtle p-[14px]" aria-labelledby="dummy-submit-title">
      <Switch
        checked={checked && !locked}
        disabled={locked}
        aria-describedby="dummy-submit-help"
        onChange={event => onChange(event.target.checked)}
        label={<strong id="dummy-submit-title" className="font-medium">Kirim data dummy [QA]</strong>}
        description="Bug Analyst boleh mengisi dan mengirim formulir dengan data uji. Default mati; run tetap read-only bila tidak diaktifkan."
      />
      <div id="dummy-submit-help" className="mt-[10px] space-y-[8px]">
        {gate.status !== "idle" && <p className="m-0 text-[12px] font-medium text-muted" role="status">{originLabel[gate.status]}</p>}
        {locked && gate.reason && <p className="help m-0" data-testid="dummy-submit-reason">{gate.reason}</p>}
        <ul className="m-0 list-disc pl-[18px] text-[12px] leading-[1.5] text-muted">
          {DUMMY_SUBMIT_RULES.map(rule => <li key={rule}>{rule}</li>)}
        </ul>
      </div>
    </section>
  );
}
