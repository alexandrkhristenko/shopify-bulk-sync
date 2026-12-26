const STATUSES: Record<string, { label: string; tone: "info" | "success" | "critical" | "neutral" }> = {
  READING: { label: "Reading the store", tone: "info" },
  PREVIEW: { label: "Ready to review", tone: "info" },
  APPLYING: { label: "Updating the store", tone: "info" },
  DONE: { label: "Done", tone: "success" },
  FAILED: { label: "Failed", tone: "critical" },
  CANCELLED: { label: "Discarded", tone: "neutral" },
};

export function StatusBadge({ status }: { status: string }) {
  const { label, tone } = STATUSES[status] ?? { label: status, tone: "neutral" };
  return <s-badge tone={tone}>{label}</s-badge>;
}
