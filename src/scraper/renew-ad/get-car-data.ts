import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';
import type { Page } from 'puppeteer-core';

import type { AdType } from '@shared/types';
import { AVTONET_EDIT_PREFIX, AVTONET_IMAGES_PREFIX, SLOW_TIMEOUT_MS } from '../constants';
import { getAdImagesDirectory, photoFiles, writeAdImagesMetadata } from '../utils/ad-images';
import { fieldValue, type CarField } from '../utils/car-fields';
import { downloadImage, reduceSharpnessDesaturateAndBlurEdges } from '../utils/images';
import { humanClick, humanReplace, jitteredWait } from '../utils/human';
import { wait } from '../utils/wait';
import { detectAdType } from './detect-ad-type';
import { setWysiwygOpis } from './fill-form-fields';

export interface CarData extends Array<CarField> {
  imagePath?: string;
}

export interface CarDataResult {
  carData: CarData;
  /** Read from the edit page heading, not from the list the ad came from. */
  adType: AdType;
}

const randomPriceOffset = (): number => {
  const offset = Math.floor(Math.random() * 50) + 1;
  return Math.random() < 0.5 ? -offset : offset;
};

const RANDOM_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** Token written into the old ad's description so the read-back can find it. */
const randomSuffix = (length = 10): string =>
  Array.from({ length }, () => RANDOM_CHARS[Math.floor(Math.random() * RANDOM_CHARS.length)]).join(
    '',
  );

/**
 * A registration year for the doomed ad that is definitely not the one it had.
 *
 * Drawing freely from the last twenty years, as this used to, left a one in
 * twenty-one chance of landing on the year already in the field. That is a
 * mutation that changes nothing, and worse, one the read-back cannot tell
 * apart from a rejected save — the value matches either way.
 *
 * Shifting from the original instead guarantees a different year, and keeps it
 * inside what the field accepts: four digits, 1900 to 2090.
 */
function randomRegistrationYear(original: string): string {
  const currentYear = new Date().getFullYear();
  const year = parseInt(original.replace(/\D/g, ''), 10);

  if (!Number.isFinite(year) || year < 1900 || year > currentYear) {
    // Nothing sensible to shift from, so anywhere in the last two decades.
    return String(currentYear - 1 - Math.floor(Math.random() * 20));
  }

  // Far enough that a year-with-tolerance comparison cannot bridge it.
  const shift = 3 + Math.floor(Math.random() * 8);
  const earlier = Math.max(1900, year - shift);
  const later = Math.min(currentYear, year + shift);

  // Direction is random, but a shift clamped back onto the original year at
  // either end of the range takes the other way instead.
  const [first, second] = Math.random() < 0.5 ? [earlier, later] : [later, earlier];
  if (first !== year) return String(first);
  if (second !== year) return String(second);
  return String(Math.max(1900, year - 1));
}

/**
 * A mileage that still reads as this car's, but far enough off to stop the two
 * ads matching on brand + model + year + km.
 *
 * Five to fifteen per cent, rounded the way an odometer reading is written.
 *
 * @returns null when the ad has no usable mileage to work from.
 */
function randomMileage(original: string): string | null {
  const km = parseInt(original.replace(/\D/g, ''), 10);
  if (!Number.isFinite(km) || km <= 0) return null;

  const delta = Math.max(1000, Math.round(km * (0.05 + Math.random() * 0.1)));
  const shifted = km + (Math.random() < 0.5 ? -delta : delta);
  const rounded = Math.max(1000, Math.round(shifted / 1000) * 1000);

  return String(rounded === km ? km + 1000 : rounded);
}

/**
 * The VIN input, which the form ships readonly and unseals on focus
 * (`onfocus="this.removeAttribute('readonly')"`). Clicking it — which
 * humanReplace does before typing — is what makes it writable.
 */
const VIN_SELECTOR = '#VIN, input[name="VIN"]';

/** Values kept on the archived ad, in the order someone rebuilding it would read them. */
const ARCHIVE_FIELDS: Array<[name: string, label: string]> = [
  ['znamkavozila', 'Znamka'],
  ['modelvozila', 'Model'],
  ['tipvozila', 'Tip'],
  ['letoReg', 'Leto registracije'],
  ['prevozenikm', 'Prevoženi km'],
  ['cena', 'Cena'],
  ['oblika', 'Oblika'],
  ['gorivoText', 'Gorivo'],
  ['VIN', 'VIN'],
];

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * What replaces the old ad's description.
 *
 * Two jobs at once. It removes the original text, which is what made the
 * archived copy read as the same ad — the old marker only appended a dozen
 * characters to a description running to thousands, so the two still matched
 * almost exactly. And it leaves the ad's real values written down on avto.net
 * itself, which is the one place they are not otherwise recoverable if the
 * replacement ad fails to publish.
 *
 * The original description is deliberately not among them: reprinting it here
 * would put the similarity straight back. It goes to the local snapshot
 * instead, which avto.net never sees.
 */
function buildArchiveNote(adId: string, carData: CarField[], marker: string): string {
  const rows = ARCHIVE_FIELDS.map(([name, label]) => {
    const value = fieldValue(carData, name);
    return value ? `${label}: ${escapeHtml(value)}` : null;
  }).filter((row): row is string => row !== null);

  return [
    `<p>${marker}</p>`,
    `<p>Izvirni podatki oglasa ${escapeHtml(adId)} pred obnovo:</p>`,
    `<p>${rows.join('<br>')}</p>`,
  ].join('');
}

/**
 * Writes the ad exactly as it was scraped, before anything is changed.
 *
 * Kept outside AdImages on purpose: that directory's existence is what decides
 * whether the photos still need downloading, so creating it early would skip
 * the download.
 */
function writeOriginalAdSnapshot(adId: string, adType: AdType, carData: CarField[]): void {
  try {
    const dir = path.join(app.getPath('userData'), 'AdBackups');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${adId}.json`),
      JSON.stringify({ adId, adType, savedAt: new Date().toISOString(), fields: carData }, null, 2),
    );
  } catch (error) {
    // A missing snapshot must not stop a renewal that is otherwise fine.
    console.warn('[getCarData] Could not write the original-ad snapshot', error);
  }
}

/**
 * The ad's photo directory, discarding one that holds no photos.
 *
 * The directory existing is what says "already downloaded", so an empty one —
 * left by a version that created it before downloading, or emptied in the
 * photo editor — used to be trusted forever: every later renewal skipped the
 * download, deleted the ad and only then found nothing to upload.
 */
function resolveAdImagesDirectory(
  carData: CarField[],
  userDataPath: string,
  adType: AdType,
): string {
  // Bounded by the number of naming schemes: each pass removes one directory,
  // and the lookup then falls through to the next scheme that exists.
  for (let pass = 0; pass < 4; pass += 1) {
    const dir = getAdImagesDirectory(carData, userDataPath, adType);
    if (!fs.existsSync(dir) || photoFiles(dir).length > 0) return dir;

    console.warn('[getCarData] Removing photo directory with no photos', { path: dir });
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return getAdImagesDirectory(carData, userDataPath, adType);
}

/**
 * Downloads every photo of the ad, or none of them.
 *
 * The set is built in a staging directory and moved into AdImages only once it
 * is complete, so a failed or interrupted download can never leave a partial
 * set behind for later renewals to publish. Any single failure throws: an ad
 * recreated with some of its photos missing is a broken ad.
 */
async function downloadAdPhotos(
  adId: string,
  urls: string[],
  targetDir: string,
  hdImages: boolean,
): Promise<void> {
  const stagingDir = path.join(
    app.getPath('userData'),
    'AdImagesStaging',
    path.basename(targetDir),
  );
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });
  console.log('[getCarData] Downloading photos', { count: urls.length, stagingDir });

  try {
    for (const [index, url] of urls.entries()) {
      const target = path.join(stagingDir, `${index}.jpg`);
      try {
        await downloadImage(url, target);
        // HD photos are uploaded untouched; standard ones are softened so the
        // replacement is not byte-identical to the ad it replaces.
        if (!hdImages) await reduceSharpnessDesaturateAndBlurEdges(target);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn('[getCarData] Photo download failed', { url, reason });
        throw new Error(
          `Slike ${index + 1} od ${urls.length} za oglas ${adId} ni bilo mogoče prenesti (${reason}). ` +
            'Obnova je prekinjena, oglas ni bil spremenjen. Poskusite znova.',
        );
      }
    }

    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    fs.renameSync(stagingDir, targetDir);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

/** One field we changed and must find changed again after the save. */
interface Expectation {
  label: string;
  selector: string;
  expected: string;
  /** The description round-trips through CKEditor, so only the marker survives verbatim. */
  contains?: boolean;
  /**
   * Compare digits only. Number fields come back formatted ("163.000"), and an
   * exact comparison would report a saved value as unsaved.
   */
  digits?: boolean;
  /**
   * The field was emptied, and "empty" has two spellings. avto.net stores a
   * cleared VIN as 0 and renders that back into the input, so an exact
   * comparison against "" reported a save that had worked as a failure and
   * aborted the renewal.
   */
  cleared?: boolean;
  /**
   * A field missing on reload is not a failed save. The VIN input is not
   * rendered on every ad type, and disappears from some forms once "objavi
   * VIN" is off — neither of which says anything about what we typed.
   */
  optional?: boolean;
}

/** Null for a field this ad type does not have, so nothing is expected of it. */
interface EditMutation {
  newPrice: string | null;
  newYear: string | null;
  newKm: string | null;
  /** Whether the old ad carries a VIN that needs emptying. */
  clearVin: boolean;
  /** Replaces the description outright; null when the ad has no description. */
  archiveNote: string | null;
  /** Token that has to show up in the saved description. */
  archiveMarker: string | null;
}

/**
 * Types the anti-duplicate changes into the open edit form, solves the captcha
 * and submits, returning what each touched field must read back as.
 */
const applyEditMutation = async (page: Page, mutation: EditMutation): Promise<Expectation[]> => {
  const expectations: Expectation[] = [];

  if (mutation.newPrice !== null) {
    console.log('[getCarData] Adjusting price', { newPrice: mutation.newPrice });
    await humanReplace(page, 'input[name="cena"]', mutation.newPrice);
    expectations.push({
      label: 'cena',
      selector: 'input[name="cena"]',
      expected: mutation.newPrice,
    });
  }

  if (mutation.newYear !== null) {
    console.log('[getCarData] Adjusting registration year', { newYear: mutation.newYear });
    await humanReplace(page, 'input[name="letoReg"]', mutation.newYear);
    expectations.push({
      label: 'letoReg',
      selector: 'input[name="letoReg"]',
      expected: mutation.newYear,
    });
  }

  if (mutation.newKm !== null) {
    console.log('[getCarData] Adjusting mileage', { newKm: mutation.newKm });
    await humanReplace(page, 'input[name="prevozenikm"]', mutation.newKm);
    expectations.push({
      label: 'prevozenikm',
      selector: 'input[name="prevozenikm"]',
      expected: mutation.newKm,
      digits: true,
    });
  }

  // Emptied rather than replaced. A generated VIN is still a VIN: it sits in
  // avto.net's database looking like a real car, and it is one the ad's own
  // photos contradict. An empty field leaves nothing for the duplicate check
  // to key on and nothing false on record.
  if (mutation.clearVin) {
    console.log('[getCarData] Clearing the VIN on the old ad');
    await humanReplace(page, VIN_SELECTOR, '');
    expectations.push({
      label: 'VIN',
      selector: VIN_SELECTOR,
      expected: '',
      cleared: true,
      optional: true,
    });
  }

  const vinObjavi = await page.$('#VINobjavi, input[name="VINobjavi"]');
  if (vinObjavi && (await vinObjavi.evaluate((el) => (el as HTMLInputElement).checked))) {
    console.log('[getCarData] Turning off "objavi VIN" on the old ad');
    await humanClick(page, '#VINobjavi, input[name="VINobjavi"]');
  }

  // Replaced, not extended. Appending left the original text in place, so the
  // archived copy still read as the same ad as the one built from it.
  if (mutation.archiveNote !== null && mutation.archiveMarker !== null) {
    console.log('[getCarData] Replacing the description with the original values');
    await setWysiwygOpis(page, mutation.archiveNote);
    expectations.push({
      label: 'opis',
      selector: 'textarea[name="opombe"]',
      expected: mutation.archiveMarker,
      contains: true,
    });
  }

  console.log('[getCarData] Submitting edit form');
  await jitteredWait(3);
  // avto.net dropped the arithmetic captcha from this form. createNewAd still
  // calls solveCaptcha, which costs nothing while the field is absent.
  await Promise.all([
    page.waitForNavigation({ timeout: SLOW_TIMEOUT_MS }).catch(() => undefined),
    humanClick(page, 'button[name=ADVIEW]'),
  ]);
  await jitteredWait(3);

  return expectations;
};

/**
 * Reloads the edit form and reports which of our changes are missing.
 *
 * Clicking ADVIEW only proves a navigation happened. avto.net re-renders the
 * same edit page when it rejects a submission, which is indistinguishable from
 * a successful save until the values are read back.
 */
const findUnsavedFields = async (
  page: Page,
  editUrl: string,
  expectations: Expectation[],
): Promise<string[]> => {
  await page.goto(editUrl, { timeout: 0 });
  await page.waitForSelector('button[name=ADVIEW]', { timeout: 0 });
  await wait(3);

  const digitsOf = (value: string): string => value.replace(/\D/g, '');

  const mismatches: string[] = [];
  for (const { label, selector, expected, contains, digits, cleared, optional } of expectations) {
    const actual = await page
      .$eval(selector, (el) => (el as HTMLInputElement | HTMLTextAreaElement).value)
      .catch(() => null);

    if (actual === null && optional) {
      console.log('[getCarData] Optional field absent on reload, not checking it', { label });
      continue;
    }

    const matches = (value: string): boolean => {
      // "" and "0" both mean the field was emptied; avto.net writes back 0.
      if (cleared) return value.trim() === '' || value.trim() === '0';
      if (digits) return digitsOf(value) === digitsOf(expected);
      if (contains) return value.includes(expected);
      return value.trim() === expected;
    };
    const saved = actual !== null && matches(actual);
    if (!saved) {
      // Descriptions run to thousands of characters and this string ends up in
      // a dialog, so show only enough of the value to recognise it.
      const shown = actual === null ? '—' : actual.length > 60 ? `${actual.slice(0, 60)}…` : actual;
      // The VIN is cleared rather than rewritten, and `pričakovano ""` reads
      // like a bug in the message rather than an empty field.
      const wanted = cleared ? 'prazno' : `"${expected}"`;
      mismatches.push(`${label} (pričakovano ${wanted}, na strani "${shown}")`);
    }
  }

  return mismatches;
};

/**
 * Applies the edit and refuses to continue unless it actually landed.
 *
 * A silently rejected submit used to be invisible: the ad was deleted anyway
 * and recreated with its original VIN, which is exactly the duplicate avto.net
 * refuses. Throwing here costs nothing — deleteOldAd has not run yet.
 */
const submitEditAndVerify = async (
  page: Page,
  editUrl: string,
  mutation: EditMutation,
): Promise<void> => {
  const expectations = await applyEditMutation(page, mutation);
  const mismatches = await findUnsavedFields(page, editUrl, expectations);

  if (mismatches.length > 0) {
    console.warn('[getCarData] Edit did not save', { mismatches });
    throw new Error(
      `Sprememb na starem oglasu ni bilo mogoče shraniti (${mismatches.join('; ')}). ` +
        'Obnova je prekinjena, oglas ni bil izbrisan.',
    );
  }

  console.log('[getCarData] Edit saved and verified');
};

/**
 * Scrapes every field off an ad's edit form, secures its photos on disk, then
 * rewrites the parts of it that identify the car and re-submits.
 *
 * The rewrite is deliberate, and it is applied to the ad we are about to
 * delete rather than to its replacement: the new ad has to stay accurate for
 * buyers, while the archived copy only has to stop looking like it. Price,
 * registration year, mileage, VIN and description all move, because avto.net
 * matches an incoming ad against the archive and offers to restore the old one
 * instead of publishing.
 */
export const getCarData = async (
  page: Page,
  adId: string,
  hdImages: boolean,
  sourceType: AdType | undefined,
  testMode = false,
): Promise<CarDataResult> => {
  const userDataPath = app.getPath('userData');
  page.setDefaultTimeout(SLOW_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(SLOW_TIMEOUT_MS);

  const editUrl = `${AVTONET_EDIT_PREFIX}${adId}`;
  console.log('[getCarData] Start', { adId, sourceType, hdImages, editUrl, testMode });

  await page.goto(editUrl, { timeout: 0 });
  await page.waitForSelector('button[name=ADVIEW]', { timeout: 0 });
  await wait(3);

  // Resolve the type here, while nothing destructive has happened yet.
  const adType = await detectAdType(page, sourceType);

  const textAreas = await page.$$eval('textarea', (nodes) =>
    nodes.map((n) => ({
      name: (n as HTMLTextAreaElement).name,
      value: (n as HTMLTextAreaElement).value,
    })),
  );

  const checkboxes = await page.$$eval('input[type=checkbox]', (nodes) =>
    nodes.map((n) => {
      const input = n as HTMLInputElement;
      // Brand-compatibility boxes share a name, so keep the value in the key.
      const augmentedName =
        input.name === 'opombeznamka' && input.value ? `${input.name}|${input.value}` : input.name;
      return { name: augmentedName, value: input.checked ? '1' : '0' };
    }),
  );

  const selects = await page.$$eval('select', (nodes) =>
    nodes.map((n) => {
      const select = n as HTMLSelectElement;
      const opt = select.options[select.selectedIndex];
      return {
        name: select.name,
        value: select.value,
        selectedText: opt ? (opt.textContent?.trim() ?? null) : null,
      };
    }),
  );

  // Checkboxes are excluded because they are already scraped above, as their
  // *checked state*. A plain `input` scrape reads `value` instead, which for a
  // checkbox is its static attribute ("1", or the brand name on opombeznamka)
  // no matter whether the box is ticked — a second entry under the same name
  // that says nothing about the ad. It shadowed the real one wherever the
  // checkbox entry was stored under a different key (opombeznamka|BMW), which
  // is how every brand-compatibility box ended up unticked on the new ad.
  const inputs = await page.$$eval('input:not([type=checkbox])', (nodes) =>
    nodes.map((n) => ({
      name: (n as HTMLInputElement).name,
      value: (n as HTMLInputElement).value,
    })),
  );

  // Read the description from the textarea CKEditor binds to, rather than
  // assuming the first iframe on the page is the editor.
  const htmlOpis = textAreas.find((t) => t.name === 'opombe')?.value ?? null;

  const carData: CarData = [
    ...textAreas,
    ...checkboxes,
    ...selects.map(({ name, value }) => ({ name, value })),
    ...inputs,
    { name: 'htmlOpis', value: htmlOpis },
  ];

  // The new-ad page picks fuel by label, not by the edit page's numeric code.
  const gorivoSelect = selects.find((s) => s.name === 'gorivo');
  if (gorivoSelect?.selectedText) {
    carData.push({ name: 'gorivoText', value: gorivoSelect.selectedText });
  }

  // Photos come before the rewrite below, not after it. A photo that cannot be
  // fetched has to stop the renewal while the live ad is still untouched;
  // stopping after the rewrite left it online with a made-up price, year and
  // mileage, which the next attempt then scraped as the "original".
  console.log('[getCarData] Navigating to images page');
  await page.goto(`${AVTONET_IMAGES_PREFIX}${adId}`, { timeout: 0 });
  await wait(3);

  const allImgSrcs = await page.$$eval('img', (imgs) =>
    imgs.map((img) => (img as HTMLImageElement).src),
  );
  let adImages = allImgSrcs.filter((src) => src.includes('images.avto.net'));

  const adImagesDirectory = resolveAdImagesDirectory(carData, userDataPath, adType);
  carData.imagePath = adImagesDirectory;

  if (adImages.length === 0 && fs.existsSync(adImagesDirectory)) {
    // A renewal that stopped after stripping the old ad's photos leaves it
    // online without any. The set saved on disk is still complete, so a retry
    // can go on with that instead of refusing.
    console.log('[getCarData] No photos online, using the saved set', { path: adImagesDirectory });
  } else if (adImages.length === 0) {
    // Bail out before anything destructive: without photos we would publish an
    // empty ad and have already deleted the original.
    const diag = await page.evaluate(() => ({
      title: document.title,
      bodyTextSnippet: (document.body?.innerText ?? '').slice(0, 400),
    }));
    console.log('[getCarData] Images-page diagnostics (no matches)', diag);
    throw new Error(
      `Za oglas ${adId} ni bilo mogoče najti nobene slike — obnova prekinjena pred brisanjem.`,
    );
  }

  adImages = adImages.map((img) => img.replace('_160', ''));
  if (hdImages) {
    adImages = adImages.map((img) => img.replace('.jpg', '_HD.jpg'));
  }

  if (!fs.existsSync(adImagesDirectory)) {
    await downloadAdPhotos(adId, adImages, adImagesDirectory, hdImages);
  } else {
    console.log('[getCarData] Images already downloaded', { path: adImagesDirectory });
  }

  if (testMode) {
    console.log('[getCarData] Test mode: skipping edit-form mutation and submit');
  } else {
    // The photo step navigated away, and the rewrite types into the open form.
    await page.goto(editUrl, { timeout: 0 });
    await page.waitForSelector('button[name=ADVIEW]', { timeout: 0 });
    await wait(3);

    const priceField = inputs.find((i) => i.name === 'cena');
    const letoRegValue = fieldValue(carData, 'letoReg');
    const kmValue = fieldValue(carData, 'prevozenikm');
    const vinValue = fieldValue(carData, 'VIN');

    // Written before anything on the page is touched, so there is a complete
    // copy of the ad — description included — even if the edit below is
    // rejected halfway or the replacement never publishes.
    writeOriginalAdSnapshot(adId, adType, carData);

    // Generated up front so the read-back has an exact string to look for
    // inside the saved description.
    const archiveMarker = htmlOpis !== null ? `ARHIV-${adId}-${randomSuffix()}` : null;

    await submitEditAndVerify(page, editUrl, {
      newPrice: priceField
        ? String(Math.max(100, (parseInt(priceField.value, 10) || 1000) + randomPriceOffset()))
        : null,
      newYear: letoRegValue ? randomRegistrationYear(letoRegValue) : null,
      newKm: kmValue ? randomMileage(kmValue) : null,
      clearVin: vinValue !== undefined,
      archiveNote: archiveMarker === null ? null : buildArchiveNote(adId, carData, archiveMarker),
      archiveMarker,
    });
  }

  carData.push({ name: 'images', value: adImages });

  // Written every time, not just on download, so sets saved by earlier
  // versions pick up a proper name the next time their ad is renewed. The
  // values are read at the same point the directory name was built from them,
  // so the label always matches the directory it sits in.
  writeAdImagesMetadata(adImagesDirectory, {
    adId,
    adType,
    // Wheels carry their make in "znamka"; vehicles in "znamkavozila".
    brand: fieldValue(carData, 'znamkavozila') ?? fieldValue(carData, 'znamka'),
    model: fieldValue(carData, 'modelvozila'),
    year: fieldValue(carData, 'letoReg'),
    km: fieldValue(carData, 'prevozenikm'),
    wheel:
      adType === 'platisca'
        ? {
            width: fieldValue(carData, 'sirina'),
            inches: fieldValue(carData, 'col'),
            bolts: fieldValue(carData, 'vijakov'),
            boltCircle: fieldValue(carData, 'premer'),
            offset: fieldValue(carData, 'ET'),
          }
        : undefined,
    savedAt: new Date().toISOString(),
  });

  console.log('[getCarData] Done', {
    fields: carData.length,
    imageCount: adImages.length,
    adType,
  });
  return { carData, adType };
};
