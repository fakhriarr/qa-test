import { notFound } from "next/navigation";

export default async function BugHuntFixturePage({ searchParams }: {
  searchParams: Promise<{ scenario?: string }>;
}) {
  if (process.env.NODE_ENV !== "development") notFound();
  const { scenario } = await searchParams;
  const { default: BugHuntPreview } = await import("../../../../tests/fixtures/bug-hunt-preview");
  return <BugHuntPreview scenario={scenario} />;
}
