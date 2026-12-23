import { DUMMY_SUBMIT_RULES, LOGIN_GATED_COPY, type DummyGate, type RunMode } from "@/components/bug-hunt-policy";
import { StatusChip } from "@/components/ui";

export function LoginGatedNote() {
  return <p className="help" data-testid="login-gated-note">{LOGIN_GATED_COPY}</p>;
}

export function ModeBadge({ mode }: { mode: RunMode }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-[8px]">
      <StatusChip tone={mode.kind === "dummy_submit" ? "active" : "neutral"}>{mode.label}</StatusChip>
      {mode.reason && <span className="text-[0.76rem] text-muted">{mode.reason}</span>}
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
    <section className="field rounded-[12px] border border-border bg-surface-subtle p-[14px]" aria-labelledby="dummy-submit-title">
      <label className={`flex items-start gap-[10px] ${locked ? "cursor-not-allowed opacity-80" : "cursor-pointer"}`}>
        <input
          type="checkbox"
          role="switch"
          className="mt-[2px] h-[16px] w-[16px] flex-none accent-brand"
          checked={checked && !locked}
          disabled={locked}
          aria-describedby="dummy-submit-help"
          onChange={event => onChange(event.target.checked)}
        />
        <span className="flex min-w-0 flex-col gap-[3px]">
          <strong id="dummy-submit-title" className="text-[0.86rem] text-ink">Kirim data dummy [QA]</strong>
          <span className="text-[0.76rem] leading-[1.4] text-muted">
            Bug Analyst boleh mengisi dan mengirim formulir dengan data uji. Default mati; run tetap read-only bila tidak diaktifkan.
          </span>
        </span>
      </label>
      <div id="dummy-submit-help" className="mt-[10px] space-y-[8px]">
        {gate.status !== "idle" && <p className="m-0 text-[0.76rem] font-semibold text-muted" role="status">{originLabel[gate.status]}</p>}
        {locked && gate.reason && <p className="help m-0" data-testid="dummy-submit-reason">{gate.reason}</p>}
        <ul className="m-0 list-disc pl-[18px] text-[0.76rem] leading-[1.5] text-muted">
          {DUMMY_SUBMIT_RULES.map(rule => <li key={rule}>{rule}</li>)}
        </ul>
      </div>
    </section>
  );
}
