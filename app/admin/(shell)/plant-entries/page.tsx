import { getFirestore } from 'firebase-admin/firestore';

import { PageHeader, PageShell } from '@/components/admin/PageHeader';
import { AdminTable } from '@/components/admin/table/AdminTable';
import { PLANT_ENTRY_COLUMNS } from '@/components/admin/table/columns';
import { BUTTON_SECONDARY } from '@/components/admin/tokens';
import { requireAdminPage } from '@/lib/admin-page-guard';
import { initAdmin } from '@/lib/firebase-admin';
import { PLANT_ENTRY_LABELS } from '@/lib/plant-entry-copy';
import {
  ACCEPTED_TERMS_LABEL,
  DATE_SUBMITTED_LABEL,
  type RegisterRow,
} from '@/lib/plant-entry-register';
import { fetchRegisterRows } from '@/lib/plant-entry-register-store';
import { requestHostContext } from '@/lib/request-deploy-env';

// /admin/plant-entries -- the plant entry register (spec F5): every plant entry, one row per plant,
// ordered by grower surname, with a download. Personal data, so it is a server component that
// renders the rows to HTML: no entry reaches a client bundle, and the page is never cached.
// Guarded by requireAdminPage as its first await, before any data is read.
export const dynamic = 'force-dynamic';

const EXPORT_HREF = '/api/admin/plant-entries/export';
const EMPTY_TEXT = 'No plant entries have been submitted yet.';
const PAGE_TITLE = 'Plant entries';
const DOWNLOAD_LABEL = 'Download';

function renderCell(columnId: string, row: RegisterRow): React.ReactNode {
  switch (columnId) {
    case 'surname':
      return row.surname;
    case 'name':
      return row.name;
    case 'societyName':
      return row.societyName;
    case 'plantName':
      return row.plantName;
    case 'classNumber':
      return row.classNumber;
    case 'nationalShowJudging':
      return row.nationalShowJudging;
    case 'saocJudging':
      return row.saocJudging;
    case 'plantId':
      return row.plantId;
    case 'acceptedTerms':
      return row.acceptedTerms;
    case 'dateSubmitted':
      return row.dateSubmitted;
    default:
      return null;
  }
}

function cellTitle(columnId: string, row: RegisterRow): string | undefined {
  switch (columnId) {
    case 'societyName':
      return row.societyName;
    case 'plantName':
      return row.plantName;
    case 'dateSubmitted':
      return row.dateSubmitted;
    default:
      return undefined;
  }
}

export default async function PlantEntriesAdminPage() {
  await requireAdminPage('view-plant-entries');
  const rows = await fetchRegisterRows(getFirestore(initAdmin()), (await requestHostContext()).env);

  return (
    <PageShell>
      <PageHeader
        title={PAGE_TITLE}
        actions={
          <a href={EXPORT_HREF} download className={BUTTON_SECONDARY}>
            {DOWNLOAD_LABEL}
          </a>
        }
      />
      <AdminTable
        caption={PAGE_TITLE}
        columns={PLANT_ENTRY_COLUMNS}
        rows={rows}
        getRowId={(row) => row.rowId}
        renderCell={renderCell}
        cellTitle={cellTitle}
        emptyText={EMPTY_TEXT}
        card={(row) => ({
          title: `${row.surname}, ${row.name}`,
          status: row.plantId,
          fields: [
            { label: PLANT_ENTRY_LABELS.plantName, value: row.plantName },
            { label: PLANT_ENTRY_LABELS.classNumber, value: row.classNumber },
            { label: PLANT_ENTRY_LABELS.nationalShowJudging, value: row.nationalShowJudging },
            { label: PLANT_ENTRY_LABELS.saocJudging, value: row.saocJudging },
            { label: ACCEPTED_TERMS_LABEL, value: row.acceptedTerms },
            { label: DATE_SUBMITTED_LABEL, value: row.dateSubmitted },
          ],
        })}
      />
    </PageShell>
  );
}
