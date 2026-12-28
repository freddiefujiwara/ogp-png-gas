/**
 * Configuration for the OGP generation
 */
const CONFIG = {
  TEMPLATE_ID: "19WVKprEJMvo0IRMY2oDEiv0yTnJRq17JpHuDSTAm-ww",
  TEMP_FILE_NAME: "temp_ogp",
  // format=url copies get their own name so the delayed cleanup for
  // that path never touches the base64 path's short-lived copies.
  TEMP_URL_FILE_NAME: "temp_ogp_url",
  // A format=url copy must stay alive until the caller has fetched
  // the export URL, so it is kept for a day and trashed by a later
  // format=url call (see cleanupOldUrlTemps_).
  TEMP_URL_RETENTION_MS: 24 * 60 * 60 * 1000,
  OUTPUT_FILE_NAME: "ogp.png",
  PLACEHOLDER: "{{title}}",
  // Cache files live in this subfolder of the template's folder, so
  // they do not pile up next to the template itself.
  CACHE_FOLDER_NAME: "ogp-png-gas"
};

const normalizeOgpTitle_ = (title) =>
  truncateToWeightedLength(replaceNewlines(title), 66);

const imageJsonResponse_ = (payload) =>
  ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);

// --- UrlFetch consumption metering ---
// Counts UrlFetchApp calls per Pacific-Time day (the daily UrlFetch
// quota resets at midnight Pacific Time) in script properties under
// urlfetch_count_YYYY-MM-DD, keeping the most recent 14 days. Read
// back via action=urlfetch_stats. Metering is best-effort: a failure
// here must never break the main flow, and it uses no UrlFetch itself.
export const URLFETCH_COUNT_PREFIX_ = 'urlfetch_count_';

export const urlFetchPacificDate_ = (nowMs) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const byType = {};
  parts.forEach((part) => { byType[part.type] = part.value; });
  return `${byType.year}-${byType.month}-${byType.day}`;
};

// Counts are buffered in execution memory and written to script
// properties only on flush: when 50 or more are pending, when the
// next fetch happens 10+ seconds after the first pending count and
// 20 or more are pending, when stats are read (any pending count),
// and at the exit of the main entry points (doGet/doPost and the
// main triggers) when 20 or more are pending. Below 20 pending at
// exit (or on the 10-second check) the counts are discarded without
// touching properties, so a one-fetch execution does no property
// read/write at all. Metering is therefore best-effort and
// under-counts small executions; it must never break the main flow.
// A flush is one getProperty + one setProperty per pending day
// (normally one day), held under the script lock so concurrent
// executions cannot overwrite each other's increments.
let urlFetchPending_ = {};
let urlFetchPendingTotal_ = 0;
let urlFetchPendingSinceMs_ = 0;
let urlFetchPrunedDate_ = '';

// Flush minimum is 1 (2026-12-28): with a minimum of 20, small
// executions dropped their counts, so recorded totals could not
// explain account-wide UrlFetch quota exhaustion (ai-gas #64).
const URLFETCH_FLUSH_MIN_PENDING_ = 1;

const discardUrlFetchPending_ = () => {
  urlFetchPending_ = {};
  urlFetchPendingTotal_ = 0;
  urlFetchPendingSinceMs_ = 0;
};

export const flushUrlFetchCount_ = () => {
  let lock = null;
  let lockAcquired = false;
  try {
    if (!urlFetchPendingTotal_) return true;
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return false;
    // Serialize the get+set below under the script lock so concurrent
    // executions cannot read the same current value and overwrite
    // each other's increments. If this execution already holds the
    // script lock, the flush is already serialized and must not
    // release the outer lock. If the lock cannot be obtained
    // quickly, discard the pending counts (best-effort under-count)
    // rather than block the main flow or write unlocked. Where
    // LockService is unavailable (tests, other environments), flush
    // without it instead of breaking.
    try {
      if (typeof LockService !== 'undefined' && LockService && LockService.getScriptLock) {
        lock = LockService.getScriptLock();
      }
    } catch (err) { lock = null; }
    if (lock && typeof lock.tryLock === 'function') {
      let alreadyHeld = false;
      try {
        alreadyHeld = typeof lock.hasLock === 'function' && lock.hasLock();
      } catch (err) { alreadyHeld = false; }
      if (!alreadyHeld) {
        let obtained = false;
        try { obtained = lock.tryLock(1000); } catch (err) { obtained = false; }
        if (!obtained) {
          discardUrlFetchPending_();
          return false;
        }
        lockAcquired = true;
      }
    }
    const properties = PropertiesService.getScriptProperties();
    Object.keys(urlFetchPending_).sort().forEach((date) => {
      const key = 'urlfetch_count_' + date;
      const current = parseInt(properties.getProperty(key) || '0', 10);
      properties.setProperty(key, String((Number.isNaN(current) ? 0 : current) + urlFetchPending_[date]));
      urlFetchPendingTotal_ -= urlFetchPending_[date];
      delete urlFetchPending_[date];
    });
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = 0;
    // Prune keys older than the most recent 14 days (today + 13),
    // at most once per Pacific day per execution.
    const today = urlFetchPacificDate_(Date.now());
    if (urlFetchPrunedDate_ !== today && properties.getProperties && properties.deleteProperty) {
      urlFetchPrunedDate_ = today;
      const cutoffMs = Date.parse(`${today}T00:00:00Z`) - 13 * 24 * 60 * 60 * 1000;
      Object.keys(properties.getProperties() || {}).forEach((k) => {
        const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
        if (match && Date.parse(`${match[1]}T00:00:00Z`) < cutoffMs) {
          properties.deleteProperty(k);
        }
      });
    }
    return !urlFetchPendingTotal_;
  } catch (err) { /* metering must never break the main flow */ return false; } finally {
    if (lockAcquired && lock && typeof lock.releaseLock === 'function') {
      try { lock.releaseLock(); } catch (err) { /* ignore */ }
    }
  }
};

// Entry-point exit flush: only write properties when at least 20
// counts are pending. Smaller pending counts are discarded, so a
// one-fetch execution does no property read/write at all; metering
// is best-effort and under-counts such small executions.
export const flushUrlFetchCountAtExit_ = () => {
  if (urlFetchPendingTotal_ < URLFETCH_FLUSH_MIN_PENDING_) {
    discardUrlFetchPending_();
    return true;
  }
  return flushUrlFetchCount_();
};

export const meterUrlFetch_ = (count) => {
  try {
    const n = Math.floor(Number(count));
    if (!Number.isFinite(n) || n < 1) return;
    const nowMs = Date.now();
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_MIN_PENDING_ && urlFetchPendingSinceMs_
      && nowMs - urlFetchPendingSinceMs_ >= 10000
      && !flushUrlFetchCount_()) {
      // Back off after a failed flush instead of retrying the
      // property write on every following fetch.
      urlFetchPendingSinceMs_ = nowMs;
    }
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = nowMs;
    const date = urlFetchPacificDate_(nowMs);
    urlFetchPending_[date] = (urlFetchPending_[date] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= 50) flushUrlFetchCount_();
  } catch (err) { /* metering must never break the main flow */ }
};

export const urlFetchStats_ = () => {
  flushUrlFetchCount_();
  const counts = {};
  try {
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return counts;
    const all = PropertiesService.getScriptProperties().getProperties() || {};
    Object.keys(all).sort().forEach((k) => {
      const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
      if (match) {
        const n = parseInt(all[k], 10);
        counts[match[1]] = Number.isNaN(n) ? 0 : n;
      }
    });
  } catch (err) { /* return whatever was collected */ }
  return counts;
};

// This app has no user authentication of its own, so the stats
// action is gated by a dedicated script-property token instead and
// fails closed while the property is unset: only a caller holding
// URLFETCH_STATS_TOKEN (the owner / their collector) can read counts.
export const URLFETCH_STATS_TOKEN_PROPERTY_ = 'URLFETCH_STATS_TOKEN';

export const hasValidUrlFetchStatsToken_ = (provided) => {
  try {
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return false;
    const expected = PropertiesService.getScriptProperties()
      .getProperty(URLFETCH_STATS_TOKEN_PROPERTY_);
    return Boolean(expected) && typeof provided === 'string' && provided === expected;
  } catch (err) { return false; }
};

export const fetchMetered_ = (...args) => {
  meterUrlFetch_(1);
  return UrlFetchApp.fetch(...args);
};

// Rendering is expensive (a Slides copy, an open and an export per
// call). Keep that lifecycle behind the cache, keyed by the normalized
// title that will actually appear in the image.
function readOrRenderPng_(title) {
  const templateFile = DriveApp.getFileById(CONFIG.TEMPLATE_ID);
  const cached = readCachedImage_(templateFile, title);
  if (cached) return cached;

  const blob = generateOgpImage(templateFile, title);
  writeCachedImage_(templateFile, title, blob);
  return Utilities.base64Encode(blob.getBytes());
}

/**
 * Handles GET requests to the Web App.
 * Returns the OGP image as a Base64 encoded string.
 *
 * @param {Object} e - Event object from GAS Web App
 * @returns {GoogleAppsScript.Content.TextOutput} Base64 encoded PNG or error message
 */
function doGetInner_(e) {
  if (e && e.parameter && e.parameter.action === 'urlfetch_stats') {
    if (!hasValidUrlFetchStatsToken_(e.parameter.token)) {
      return imageJsonResponse_({ ok: false, status: 401, error: 'unauthorized' });
    }
    return imageJsonResponse_({ ok: true, counts: urlFetchStats_() });
  }
  const title = normalizeOgpTitle_((e && e.parameter && e.parameter.t) || "No Title");

  try {
    // Separate mouth for callers that fetch the PNG themselves
    // (GitHub Actions): format=url returns only the export URL and
    // spends no UrlFetch quota in this app. The default response
    // ({ png: base64 }) is unchanged for existing callers.
    if (e && e.parameter && e.parameter.format === 'url') {
      return imageJsonResponse_({ url: renderPngUrl_(title) });
    }
    return imageJsonResponse_({ png: readOrRenderPng_(title) });
  } catch (error) {
    console.error('Failed to generate OGP image:', error);
    return imageJsonResponse_({
      error: 'Failed to generate image',
      details: error.toString()
    });
  }
}

export function doGet(e) {
  try {
    return doGetInner_(e);
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

const titleCacheFileName_ = (title) => {
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    title,
    Utilities.Charset.UTF_8
  );
  const hex = digest
    .map((b) => ('0' + (b & 0xff).toString(16)).slice(-2))
    .join('');
  return `ogp-cache-${hex}.png`;
};

// The cache folder is the CACHE_FOLDER_NAME subfolder of the folder
// that holds the template. Reads also check the parent folder itself,
// where cache files lived before the subfolder was introduced, so
// existing entries keep hitting. Writes always go to the subfolder,
// creating it on first use.
function cacheFolder_(parent, create) {
  const folders = parent.getFoldersByName(CONFIG.CACHE_FOLDER_NAME);
  if (folders.hasNext()) return folders.next();
  return create ? parent.createFolder(CONFIG.CACHE_FOLDER_NAME) : null;
}

function findCacheFile_(folder, title) {
  const files = folder.getFilesByName(titleCacheFileName_(title));
  return files.hasNext() ? files.next() : null;
}

function templateParentFolder_(templateFile) {
  const parents = templateFile.getParents();
  return parents.hasNext() ? parents.next() : null;
}

// Both cache helpers are best-effort: any Drive hiccup falls back to a
// fresh render (read) or is simply skipped (write).
function readCachedImage_(templateFile, title) {
  try {
    const parent = templateParentFolder_(templateFile);
    if (!parent) return null;
    const subfolder = cacheFolder_(parent, false);
    const file = (subfolder && findCacheFile_(subfolder, title)) || findCacheFile_(parent, title);
    if (!file) return null;
    return Utilities.base64Encode(file.getBlob().getBytes());
  } catch (e) {
    return null;
  }
}

function writeCachedImage_(templateFile, title, blob) {
  try {
    const parent = templateParentFolder_(templateFile);
    if (!parent) return;
    const folder = cacheFolder_(parent, true);
    if (!folder) return;
    folder.createFile(blob.setName(titleCacheFileName_(title)));
  } catch (e) {
    /* cache is best-effort */
  }
}

/**
 * Generates an OGP image from a Google Slides template.
 *
 * @param {GoogleAppsScript.Drive.File} templateFile - The template file
 * @param {string} title - The title to replace in the template
 * @returns {GoogleAppsScript.Base.Blob} The PNG blob
 */
function createTitlePresentation_(templateFile, title, tempFileName) {
  const tempFile = templateFile.makeCopy(tempFileName);
  try {
    const presentation = SlidesApp.openById(tempFile.getId());
    const slide = presentation.getSlides()[0];

    // Replace placeholder with actual title
    slide.replaceAllText(CONFIG.PLACEHOLDER, title);
    presentation.saveAndClose();
    return tempFile;
  } catch (error) {
    tempFile.setTrashed(true);
    throw error;
  }
}

const exportPngUrl_ = (tempId) =>
  `https://docs.google.com/presentation/d/${tempId}/export/png`;

function generateOgpImage(templateFile, title) {
  const tempFile = createTitlePresentation_(templateFile, title, CONFIG.TEMP_FILE_NAME);

  try {
    // Export the slide as PNG using the thumbnail export URL
    const options = {
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() }
    };
    const response = fetchMetered_(exportPngUrl_(tempFile.getId()), options);
    return response.getBlob().setName(CONFIG.OUTPUT_FILE_NAME);
  } finally {
    // Ensure the temporary file is deleted even if an error occurs
    tempFile.setTrashed(true);
  }
}

// Best-effort sweep of format=url copies whose retention has passed.
// A failure here must never break rendering a new image.
function cleanupOldUrlTemps_() {
  try {
    const cutoff = Date.now() - CONFIG.TEMP_URL_RETENTION_MS;
    const files = DriveApp.getFilesByName(CONFIG.TEMP_URL_FILE_NAME);
    while (files.hasNext()) {
      const file = files.next();
      if (!file.isTrashed() && file.getDateCreated().getTime() < cutoff) {
        file.setTrashed(true);
      }
    }
  } catch (e) {
    /* cleanup is best-effort */
  }
}

// format=url path: hand the caller the Slides export URL instead of
// fetching the PNG here, so this app spends no UrlFetch quota. The
// copy is link-shared (view only) so the caller can fetch the export
// URL without this app's OAuth token; it holds only the title slide
// the caller asked to render. It cannot be trashed yet -- the caller
// fetches after this response -- so cleanupOldUrlTemps_ removes it
// once the retention window has passed.
function renderPngUrl_(title) {
  const templateFile = DriveApp.getFileById(CONFIG.TEMPLATE_ID);
  cleanupOldUrlTemps_();
  const tempFile = createTitlePresentation_(templateFile, title, CONFIG.TEMP_URL_FILE_NAME);
  try {
    tempFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return exportPngUrl_(tempFile.getId());
  } catch (error) {
    tempFile.setTrashed(true);
    throw error;
  }
}

/**
 * Truncates a string to stay within the maximum weighted length.
 * @param {string} str
 * @param {number} maxWeight
 * @returns {string}
 */
export function truncateToWeightedLength(str, maxWeight) {
  if (typeof str !== 'string') return '';
  // A non-numeric limit used to leak text past the intended bound
  // ('3' + 0.0001 concatenates to '30.0001'; true acts as 1.0001).
  const limit = (typeof maxWeight === 'number' && !Number.isNaN(maxWeight)) ? maxWeight : 0;
  let currentWeight = 0;
  let result = '';
  // Iterate by code point: a per-code-unit loop can keep the high half
  // of a surrogate pair whose low half no longer fits, emitting a lone
  // surrogate. A pair is taken whole (at its combined weight) or not
  // at all; weights per code unit are unchanged.
  for (const char of str) {
    let weight = 0;
    for (let i = 0; i < char.length; i++) {
      const charCode = char.charCodeAt(i);
      weight += ((charCode >= 0x0000 && charCode <= 0x007F) || (charCode >= 0xFF61 && charCode <= 0xFF9F)) ? 1 : 1.65;
    }

    if (currentWeight + weight <= limit + 0.0001) { // Add small epsilon for floating point comparison
      result += char;
      currentWeight += weight;
    } else {
      break;
    }
  }
  return result;
}

/**
 * Replaces all occurrences of newlines with a single space.
 * @param {string} str
 * @returns {string}
 */
export function replaceNewlines(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/\r?\n/g, ' ');
}
