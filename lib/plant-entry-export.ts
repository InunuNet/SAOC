import { buildRegisterCsv, type RegisterRow } from './plant-entry-register.ts';

/**
 * GET /api/admin/plant-entries/export. The same session and capability refusals the buyer export
 * (app/api/admin/export-csv/route.ts) returns: 401 for no or an invalid session, 403 for any other
 * session refusal or a missing capability, every response `Cache-Control: no-store`. Read only:
 * it changes nothing, so it needs no cross-site request guard. Collaborators are injected so the
 * route wires the real ones and the tests wire fakes. Nothing about an entry is ever logged.
 */

export const PLANT_ENTRY_EXPORT_CAPABILITY = 'view-plant-entries';
export const PLANT_ENTRY_EXPORT_FILENAME = 'plant-entries.csv';

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const NO_STORE = 'no-store';

export type ExportSession<Token> =
  | { ok: true; decodedToken: Token }
  | { ok: false; reason: string };

export interface PlantEntryExportDeps<Token> {
  getSession(): Promise<ExportSession<Token>>;
  hasCapability(token: Token): Promise<boolean>;
  loadRows(): Promise<RegisterRow[]>;
}

function refusal(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'Cache-Control': NO_STORE } });
}

export async function handlePlantEntryExport<Token>(
  deps: PlantEntryExportDeps<Token>,
): Promise<Response> {
  const session = await deps.getSession();
  if (!session.ok) {
    const unauthenticated = session.reason === 'no-session' || session.reason === 'invalid-session';
    return unauthenticated
      ? refusal(HTTP_UNAUTHORIZED, 'Unauthorized')
      : refusal(HTTP_FORBIDDEN, 'Forbidden');
  }
  if (!(await deps.hasCapability(session.decodedToken))) {
    return refusal(HTTP_FORBIDDEN, 'Forbidden');
  }
  const csv = buildRegisterCsv(await deps.loadRows());
  return new Response(csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${PLANT_ENTRY_EXPORT_FILENAME}"`,
      'Cache-Control': NO_STORE,
    },
  });
}
