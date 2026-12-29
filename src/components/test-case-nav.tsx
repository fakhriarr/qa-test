import Link from "next/link";

export default function TestCaseNav({ active }: { active: "generate" | "review" }) {
  const linkClass = "inline-flex min-h-[44px] items-center rounded-md px-4 text-[13px] font-medium text-ink-secondary hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-brand aria-[current=page]:bg-brand-soft aria-[current=page]:text-brand aria-[current=page]:inset-ring aria-[current=page]:inset-ring-brand";

  return (
    <nav aria-label="Test Case" className="mb-4 flex shrink-0 gap-2">
      <Link className={linkClass} href="/permintaan/baru" aria-current={active === "generate" ? "page" : undefined}>Generate</Link>
      <Link className={linkClass} href="/permintaan/review" aria-current={active === "review" ? "page" : undefined}>Review</Link>
    </nav>
  );
}
