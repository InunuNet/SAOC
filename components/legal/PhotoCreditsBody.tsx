import { PHOTO_CREDITS, type PhotoCredit } from '@/lib/data/photo-credits';
import { SiteLink } from '@/components/ui/SiteLink';
import type { Site } from '@/lib/site-hosts';

const UNSPLASH_LICENCE = 'Unsplash Licence';

type LicensedCredit = PhotoCredit & { licence: string; licenceUrl: string };

function isUnsplashCredit(credit: PhotoCredit): credit is LicensedCredit {
  return credit.licence === UNSPLASH_LICENCE && credit.licenceUrl !== null;
}

function isCommonsCredit(
  credit: PhotoCredit,
): credit is PhotoCredit & { licence: string; licenceUrl: string; sourceUrl: string } {
  return (
    credit.licence !== null &&
    credit.licenceUrl !== null &&
    credit.sourceUrl !== null &&
    !isUnsplashCredit(credit)
  );
}

/** One line per photographer and source page: the studio heroes reuse a photographer across several crops. */
function uniqueUnsplashCredits(credits: readonly PhotoCredit[]): readonly LicensedCredit[] {
  const seen = new Map<string, LicensedCredit>();
  for (const credit of credits.filter(isUnsplashCredit)) {
    const key = `${credit.author}|${credit.sourceUrl ?? ''}`;
    if (!seen.has(key)) seen.set(key, credit);
  }
  return [...seen.values()];
}

export function PhotoCreditsBody({ own }: { own: Site }) {
  const commonsCredits = PHOTO_CREDITS.filter(isCommonsCredit);
  const unsplashCredits = uniqueUnsplashCredits(PHOTO_CREDITS);
  const hasHendrikCredits = PHOTO_CREDITS.some((credit) => credit.author === 'Hendrik Schoeman');
  const linkClass = 'text-ink underline underline-offset-2';

  return (
    <div className="doc-prose">
      <ul className="list-disc space-y-2 pl-5">
        {commonsCredits.map((credit) => (
          <li key={credit.image}>
            {credit.author},{' '}
            <SiteLink own={own} className={linkClass} href={credit.licenceUrl}>
              {credit.licence}
            </SiteLink>
            ,{' '}
            <SiteLink own={own} className={linkClass} href={credit.sourceUrl}>
              Wikimedia Commons
            </SiteLink>
            {credit.changed ? ' · cropped' : null}
          </li>
        ))}
        {unsplashCredits.map((credit) => (
          <li key={`${credit.author}|${credit.sourceUrl ?? ''}`}>
            {credit.author},{' '}
            <SiteLink own={own} className={linkClass} href={credit.licenceUrl}>
              {credit.licence}
            </SiteLink>
            ,{' '}
            {credit.sourceUrl ? (
              <SiteLink own={own} className={linkClass} href={credit.sourceUrl}>
                Unsplash
              </SiteLink>
            ) : (
              'Unsplash'
            )}
            {credit.changed ? ' · cropped' : null}
          </li>
        ))}
      </ul>
      {hasHendrikCredits ? <p>Other photographs: Hendrik Schoeman.</p> : null}
    </div>
  );
}
