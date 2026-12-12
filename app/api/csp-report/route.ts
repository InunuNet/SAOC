import { handleCspReport } from '@/lib/csp-report-handler';

// Receives CSP violation reports from browsers (report-only phase). Always answers 204 and sends
// no email; the limiter order and the write budget are in lib/csp-report-handler.ts.
export async function POST(request: Request): Promise<Response> {
  return handleCspReport(request);
}
