/**
 * Configuration for the OGP generation
 */
const CONFIG = {
  TEMPLATE_ID: "19WVKprEJMvo0IRMY2oDEiv0yTnJRq17JpHuDSTAm-ww",
  TEMP_FILE_NAME: "temp_ogp",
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

export const meterUrlFetch_ = (count) => {
  try {
    if (!count || count < 1) return;
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return;
    const properties = PropertiesService.getScriptProperties();
    const today = urlFetchPacificDate_(Date.now());
    const key = URLFETCH_COUNT_PREFIX_ + today;
    const current = parseInt(properties.getProperty(key) || '0', 10);
    properties.setProperty(key, String((Number.isNaN(current) ? 0 : current) + count));
    // Prune keys older than the most recent 14 days (today + 13).
    if (properties.getProperties && properties.deleteProperty) {
      const cutoffMs = Date.parse(`${today}T00:00:00Z`) - 13 * 24 * 60 * 60 * 1000;
      Object.keys(properties.getProperties()).forEach((k) => {
        const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
        if (match && Date.parse(`${match[1]}T00:00:00Z`) < cutoffMs) {
          properties.deleteProperty(k);
        }
      });
    }
  } catch (err) { /* metering must never break the main flow */ }
};

export const urlFetchStats_ = () => {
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
export function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'urlfetch_stats') {
    return imageJsonResponse_({ ok: true, counts: urlFetchStats_() });
  }
  const title = normalizeOgpTitle_((e && e.parameter && e.parameter.t) || "No Title");

  try {
    return imageJsonResponse_({ png: readOrRenderPng_(title) });
  } catch (error) {
    console.error('Failed to generate OGP image:', error);
    return imageJsonResponse_({
      error: 'Failed to generate image',
      details: error.toString()
    });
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
function generateOgpImage(templateFile, title) {
  const tempFile = templateFile.makeCopy(CONFIG.TEMP_FILE_NAME);
  const tempId = tempFile.getId();

  try {
    const presentation = SlidesApp.openById(tempId);
    const slide = presentation.getSlides()[0];

    // Replace placeholder with actual title
    slide.replaceAllText(CONFIG.PLACEHOLDER, title);
    presentation.saveAndClose();

    // Export the slide as PNG using the thumbnail export URL
    const url = `https://docs.google.com/presentation/d/${tempId}/export/png`;
    const options = {
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() }
    };
    const response = fetchMetered_(url, options);
    return response.getBlob().setName(CONFIG.OUTPUT_FILE_NAME);
  } finally {
    // Ensure the temporary file is deleted even if an error occurs
    tempFile.setTrashed(true);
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
