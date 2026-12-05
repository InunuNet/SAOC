// An event id counts as processed only when a DECIDED outcome (an admission or a final refusal)
// was recorded under it. An attempt that failed for a reason unrelated to the ticket (a Firestore
// outage) or that was never a valid request decided nothing, so it must not consume the id: the
// phone's queued upload still has to admit the ticket. Whether a ticket is already admitted is
// answered by the ticket's own checkinEventIds, never by an audit line.
import { isDecidedOutcome } from './offline-audit';

/** True when a stored audit document (or none) means the event id is already spent. */
export function auditSpendsEventId(exists: boolean, data: Record<string, unknown> | undefined): boolean {
  return exists && isDecidedOutcome(data?.['outcome']);
}
