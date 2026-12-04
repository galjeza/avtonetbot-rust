import type { Dialog, Page } from 'puppeteer-core';

import { AVTONET_IMAGES_PREFIX } from '../constants';
import { humanClick } from '../utils/human';
import { wait } from '../utils/wait';
import { countPhotosOnPage } from './upload-images';

/**
 * The trash button under the first photo. The id is pinned in the selector so
 * that nothing but this ad's own photo-delete link can ever match — the page
 * is one click away from links that delete far more than a photo.
 */
const deleteButtonSelector = (adId: string): string =>
  `.PhotoEditThumb a.ButtonDelete[href*="ad_photos_delete.asp?id=${adId}&"]`;

/**
 * Deletes every photo from the ad that is about to be deleted.
 *
 * Runs after the photos are safely on disk and the identifying fields have been
 * rewritten, so the archived copy shares nothing recognisable with the
 * replacement. Every photo is gone or this throws, and it throws before the ad
 * is deleted: the old ad then stays online, with the photos it still has.
 */
export const removeOldAdPhotos = async (page: Page, adId: string): Promise<void> => {
  const photosUrl = `${AVTONET_IMAGES_PREFIX}${adId}`;
  const selector = deleteButtonSelector(adId);

  // The trash link is a plain navigation today; accepting any confirm keeps a
  // later "are you sure?" from blocking the page instead of failing the step.
  const acceptDialog = (dialog: Dialog): void => {
    console.log('[removeOldAdPhotos] Accepting dialog', { message: dialog.message() });
    dialog.accept().catch(() => undefined);
  };
  page.on('dialog', acceptDialog);

  try {
    await page.goto(photosUrl, { timeout: 0 });
    await wait(3);

    const initial = await countPhotosOnPage(page);
    let remaining = initial;
    console.log('[removeOldAdPhotos] Start', { adId, photos: initial });

    // Always the first photo: avto.net renumbers the rest after each delete,
    // so a TrashPhoto index taken before the click no longer points anywhere.
    // One click per photo, plus a little slack for a click that did not take.
    for (let attempt = 0; remaining > 0 && attempt < initial + 3; attempt += 1) {
      if (!(await page.$(selector))) {
        console.log('[removeOldAdPhotos] No delete button on the page', { remaining });
        break;
      }

      await Promise.all([
        page.waitForNavigation({ timeout: 60_000 }).catch(() => undefined),
        humanClick(page, selector),
      ]);
      await wait(1);

      // The delete redirects back here, but the count is taken from a fresh
      // load either way so it reflects what avto.net actually kept.
      if (!page.url().startsWith(photosUrl)) await page.goto(photosUrl, { timeout: 0 });
      await wait(1);
      remaining = await countPhotosOnPage(page);
      console.log('[removeOldAdPhotos] Photo deleted', { remaining });
    }

    console.log('[removeOldAdPhotos] Done', { adId, initial, remaining });
    if (remaining > 0) {
      throw new Error(
        `S starega oglasa ${adId} ni bilo mogoče odstraniti vseh slik (ostalo jih je ${remaining} od ${initial}). ` +
          'Obnova je prekinjena, stari oglas ni bil izbrisan — preverite ga na avto.net.',
      );
    }
  } finally {
    page.off('dialog', acceptDialog);
  }
};
