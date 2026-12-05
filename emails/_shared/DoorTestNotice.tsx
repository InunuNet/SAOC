import { DOOR_TEST_NOTICE_HEADLINE, DOOR_TEST_NOTICE_SUBLINE } from '@/lib/checkin-testing/test-marking';

// The notice block of a door-test ticket mail, same markup and words as the shipped testing notice
// (NOS Design ruling TB4-a): table markup, bgcolor plus inline styles, no web fonts and no images,
// so it survives email clients. Always renders; only the door-test mail builder passes it to the
// order confirmation template. Public callers pass nothing.
export function DoorTestNotice() {
  return (
    <table
      role="presentation"
      width="100%"
      cellPadding={0}
      cellSpacing={0}
      border={0}
      style={{ width: '100%', margin: '0 0 16px' }}
    >
      <tbody>
        <tr>
          <td
            // @ts-expect-error bgcolor is the legacy attribute Outlook honours; absent from React typings
            bgcolor="#F2C230"
            align="center"
            style={{
              backgroundColor: '#F2C230',
              color: '#14110A',
              border: '2px solid #14110A',
              padding: '12px 16px',
              textAlign: 'center',
              fontFamily: 'Arial, Helvetica, sans-serif',
            }}
          >
            <div
              style={{
                fontSize: '15px',
                lineHeight: '20px',
                fontWeight: 700,
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
              }}
            >
              {DOOR_TEST_NOTICE_HEADLINE}
            </div>
            <div style={{ fontSize: '14px', lineHeight: '20px' }}>{DOOR_TEST_NOTICE_SUBLINE}</div>
          </td>
        </tr>
      </tbody>
    </table>
  );
}
