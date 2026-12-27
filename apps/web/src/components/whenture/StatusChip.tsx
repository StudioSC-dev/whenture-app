import { Badge } from "@/components/ui/badge";

/** Where a trip stands. */
export function TripChip({ status }: { status: "planning" | "booked" | "idea" | "past" }) {
  if (status === "booked") return <Badge variant="good">Booked</Badge>;
  if (status === "idea") return <Badge variant="idea">Idea</Badge>;
  if (status === "past") return <Badge variant="neutral">Past</Badge>;
  return <Badge variant="info">Planning</Badge>;
}

/** Whether a booking is confirmed. */
export function StatusChip({ status }: { status: "confirmed" | "unconfirmed" }) {
  return status === "confirmed" ? (
    <Badge variant="good">Confirmed</Badge>
  ) : (
    <Badge variant="warn">Not confirmed yet</Badge>
  );
}
