/**
 * Removes secrets and personal data from what leaves the test machine: HTML
 * snippets, selectors, messages and URLs. They're sent to getWCAG and can be
 * shown in a pull request comment, which may be public.
 *
 * Fingerprints are made from the original element before this runs, and they
 * already ignore values and tokens, so redacting doesn't change which issues
 * count as the same.
 */

const REDACTED = "[redacted]";

const JWT = /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
// Long runs of letters and digits mixed: API keys, session ids, signatures.
// Readable slugs ("red-chair-2024-limited-edition") are left alone.
const TOKEN = /(?<![\w+=-])[A-Za-z0-9_+=-]{24,}(?![\w+=-])/g;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
const isToken = (value) => /\d/.test(value) && /[A-Za-z]/.test(value) && !SLUG.test(value);
const LONG_HEX = /\b[a-f0-9]{24,}\b/gi;
// 8 or more digits, with optional spaces or dashes: card, phone and account numbers.
const LONG_NUMBER = /(?<!\d)\d(?:[ -]?\d){7,}(?!\d)/g;

/** Masks tokens, emails and long numbers in free text. */
function redactText(value) {
  return String(value ?? "")
    .replace(JWT, REDACTED)
    .replace(EMAIL, "[email]")
    .replace(TOKEN, (match) => (isToken(match) ? REDACTED : match))
    .replace(LONG_HEX, REDACTED)
    .replace(LONG_NUMBER, "[number]");
}

/** Keeps a URL's path, drops its query string and fragment: /reset?token=abc -> /reset?… */
function redactUrlValue(value) {
  const raw = String(value ?? "");
  const cut = raw.search(/[?#]/);
  const base = cut === -1 ? raw : raw.slice(0, cut);
  return redactText(base) + (cut === -1 ? "" : `${raw[cut]}…`);
}

// Attributes whose value is never useful for fixing an issue and may be secret.
const SECRET_ATTRIBUTE =
  /^(value|nonce|integrity|content|srcdoc|data-[\w.:-]+)$|token|csrf|secret|session|password|passwd|auth|signature|api[-_]?key/i;
const URL_ATTRIBUTE = /^(href|src|action|formaction|poster|cite|background|data|ping|xlink:href)$/i;
const URL_LIST_ATTRIBUTE = /^(srcset|imagesrcset)$/i;
// With hideText, only attributes that describe the element itself keep their values.
const STRUCTURAL_ATTRIBUTE = /^(id|class|type|role|name|for|lang|dir|tabindex|aria-(?!label$|description$|valuetext$)[\w-]+|disabled|hidden|required|checked|readonly)$/i;

/**
 * HTML snippet with attribute values and text cleaned. Handles the cut-off
 * snippets axe produces (an unfinished last attribute is redacted too).
 */
function redactHtml(html, { hideText = false } = {}) {
  const source = String(html ?? "");
  // outerHTML always quotes attributes with double quotes. The closing quote
  // may be missing when the snippet was shortened.
  const withAttributes = source.replace(
    /(\s)([^\s=<>"'/]+)(\s*=\s*)"([^"]*)("?)/g,
    (match, space, name, equals, value, closing) => {
      let clean;
      if (SECRET_ATTRIBUTE.test(name)) clean = value ? "…" : "";
      else if (URL_ATTRIBUTE.test(name)) clean = redactUrlValue(value);
      else if (URL_LIST_ATTRIBUTE.test(name))
        clean = value
          .split(",")
          .map((part) => {
            const [url, ...rest] = part.trim().split(/\s+/);
            return [redactUrlValue(url), ...rest].join(" ");
          })
          .join(", ");
      else if (hideText && !STRUCTURAL_ATTRIBUTE.test(name)) clean = value ? "…" : "";
      else clean = redactText(value);
      return `${space}${name}${equals}"${clean}${closing}`;
    },
  );
  // Text between tags: names, emails and numbers of the logged-in user.
  return withAttributes.replace(/>([^<]+)/g, (match, text) =>
    hideText ? (text.trim() ? ">…" : match) : `>${redactText(text)}`,
  );
}

/** CSS selector with attribute values and URLs cleaned. */
function redactSelector(selector) {
  return redactText(
    String(selector ?? "").replace(
      /\[([^\]=~|^$*\s]+)([~|^$*]?=)("([^"]*)"|'([^']*)'|([^\]]*))\]/g,
      (match, name, operator, quoted, double, single, bare) => {
        const value = double ?? single ?? bare ?? "";
        const clean = SECRET_ATTRIBUTE.test(name)
          ? "…"
          : URL_ATTRIBUTE.test(name)
            ? redactUrlValue(value)
            : redactText(value);
        return `[${name}${operator}"${clean}"]`;
      },
    ),
  );
}

/** A page URL for reports: origin and path only. */
function redactPageUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${redactText(url.pathname)}`;
  } catch {
    return "";
  }
}

/** Error messages can quote URLs: their queries are dropped and text masked. */
function redactMessage(value) {
  return redactText(
    String(value ?? "").replace(/(https?:\/\/[^\s"'<>]+)/g, (url) => redactUrlValue(url)),
  );
}

module.exports = { redactText, redactHtml, redactSelector, redactPageUrl, redactMessage, redactUrlValue };
