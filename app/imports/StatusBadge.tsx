const STATUSES: Record<
  string,
  { label: string; tone: "info" | "success" | "warning" | "critical" | "neutral" }
> = {
  READING: { label: "Reading the store", tone: "info" },
  PREVIEW: { label: "Ready to review", tone: "info" },
  APPLYING: { label: "Updating the store", tone: "info" },
  STOPPING: { label: "Stopping", tone: "info" },
  DONE: { label: "Done", tone: "success" },
  PARTIAL: { label: "Done with problems", tone: "warning" },
  STOPPED: { label: "Stopped", tone: "warning" },
  FAILED: { label: "Failed", tone: "critical" },
  CANCELLED: { label: "Discarded", tone: "neutral" },
};

export function StatusBadge({ status }: { status: string }) {
  const { label, tone } = STATUSES[status] ?? { label: status, tone: "neutral" };
  return <s-badge tone={tone}>{label}</s-badge>;
}
