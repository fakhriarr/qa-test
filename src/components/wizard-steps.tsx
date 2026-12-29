import { useEffect, useRef } from "react";
import { Card } from "@/components/affect/card";
import { IconCheck } from "@/components/icons";

type WizardStepsProps = {
  steps: readonly { title: string; hint: string }[];
  current: number;
  onSelect: (index: number, skipValidation: boolean) => void;
};

export function WizardSteps({ steps, current, onSelect }: WizardStepsProps) {
  const activeStep = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    // Keep the active step visible when the navigation scrolls horizontally.
    const button = activeStep.current;
    if (!button) return;
    const list = button.closest("ol");
    if (list && list.scrollWidth > list.clientWidth) {
      button.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [current]);

  return (
    <ol className="flex flex-col gap-2 mb-[14px] p-1 list-none max-lg:flex-row max-lg:overflow-x-auto">
      {steps.map((item, index) => {
        const active = index === current;
        const done = index < current;
        return (
          <Card as="li" key={item.title} selected={active} interactive className="wizard-step">
            <button
              ref={active ? activeStep : undefined}
              type="button"
              className="group flex items-start gap-[10px] w-full px-3 py-[10px] text-left rounded-lg max-md:min-h-[44px]"
              aria-current={active ? "step" : undefined}
              data-done={done || undefined}
              onClick={() => onSelect(index, done)}
            >
              <span className="grid place-items-center flex-none size-[24px] rounded-full border border-border-strong bg-surface text-muted text-[12px] font-medium tabular-nums group-aria-[current=step]:border-brand group-aria-[current=step]:bg-primary-fill group-aria-[current=step]:text-on-primary group-data-[done=true]:border-done-border group-data-[done=true]:bg-done-soft group-data-[done=true]:text-done-text">
                {done ? <IconCheck size={14} /> : index + 1}
              </span>
              <span className="flex flex-col gap-[2px] min-w-0">
                <strong className="text-[13px] leading-6 text-ink group-aria-[current=step]:text-brand">{item.title}</strong>
                <span className="text-[11px] text-muted leading-[1.4] max-lg:hidden">{item.hint}</span>
              </span>
            </button>
          </Card>
        );
      })}
    </ol>
  );
}
