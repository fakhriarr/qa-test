"use client";

import { TextField } from "@/components/affect/text-field";
import { Button } from "@/components/affect/button";
import { useState } from "react";

// One entry per "Tambah" (or Enter), same pattern as the manual URL field in the Test Case wizard.
// The typed-but-not-added text is owned by the parent so it survives step changes and can block "Lanjut".
export default function BugHuntListInput({ id, label, itemLabel, placeholder, help, counter, items, onItemsChange,
  pending, onPendingChange, maxItems, maxTotalLength, issue, issueTestId }: {
  id: string;
  label: string;
  itemLabel: string;
  placeholder: string;
  help: string;
  counter: string;
  items: string[];
  onItemsChange: (items: string[]) => void;
  pending: string;
  onPendingChange: (value: string) => void;
  maxItems?: number;
  maxTotalLength?: number;
  issue?: string | null;
  issueTestId: string;
}) {
  const [addError, setAddError] = useState("");
  const full = maxItems !== undefined && items.length >= maxItems;

  function add() {
    const value = pending.trim();
    if (!value || full) return;
    if (maxTotalLength !== undefined && [...items, value].join("\n").length > maxTotalLength) {
      setAddError(`Total ${itemLabel.toLowerCase()} maksimal ${maxTotalLength.toLocaleString("id-ID")} karakter.`);
      return;
    }
    onItemsChange([...items, value]);
    onPendingChange("");
    setAddError("");
  }

  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>{label}</label>
      <div className="flex items-center gap-[9px]">
        <TextField
          id={id}
          className="flex-1 min-w-0"
          type="text"
          maxLength={2000}
          value={pending}
          placeholder={placeholder}
          aria-describedby={`${id}-help`}
          aria-invalid={issue || addError ? true : undefined}
          onChange={event => { onPendingChange(event.target.value); setAddError(""); }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); add(); }
          }}
        />
        <Button type="button" variant="secondary" size="lg" className="shrink-0" onClick={add} disabled={full || !pending.trim()}>Tambah</Button>
      </div>
      {addError && <p className="error-text" role="alert">{addError}</p>}
      {issue && <p className="banner banner-error mt-[6px] mb-0" role="alert" data-testid={issueTestId}>{issue}</p>}
      <div className="mt-[6px] flex items-center justify-between gap-[8px]">
        <p id={`${id}-help`} className="help m-0">{help}</p>
        <span className="text-[11px] text-muted tabular-nums shrink-0">{counter}</span>
      </div>
      {items.length > 0 && (
        <ul className="list-none mt-[10px] mb-0 p-0 flex flex-col gap-[8px]">
          {items.map((item, index) => (
            <li className="flex items-center gap-[8px] min-w-0" key={index}>
              <TextField
                className="flex-1 min-w-0"
                type="text"
                maxLength={2000}
                aria-label={`${itemLabel} ${index + 1}`}
                value={item}
                onChange={event => onItemsChange(items.map((old, i) => i === index ? event.target.value : old))}
                onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
              />
              <Button type="button" variant="secondary" className="shrink-0" aria-label={`Hapus ${itemLabel.toLowerCase()} ${index + 1}`}
                onClick={() => { onItemsChange(items.filter((_, i) => i !== index)); setAddError(""); }}>Hapus</Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
