const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-xsrf-token',
]);

const SENSITIVE_QUERY_KEYS = [
  'token',
  'access_token',
  'refresh_token',
  'api_key',
  'apikey',
  'secret',
  'password',
  'passwd',
  'pwd',
  'auth',
  'session',
  'sid',
  'jwt',
];

// Compared against normalized names (lowercase, separators removed), so
// `api_key`, `api-key` and `apiKey` are all the same key.
const SENSITIVE_NAME_PARTS = ['password', 'passwd', 'secret', 'token', 'apikey'];
const SENSITIVE_BODY_KEYS = new Set(['pwd', 'authorization', 'creditcard', 'cardnumber', 'cvv', 'ssn']);

const TOKEN_PATTERNS = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function hasSensitiveNamePart(name: string): boolean {
  const normalized = normalizeName(name);
  return SENSITIVE_NAME_PARTS.some((part) => normalized.includes(part));
}

function isSensitiveHeader(name: string): boolean {
  return (
    SENSITIVE_HEADER_KEYS.has(name.toLowerCase()) ||
    hasSensitiveNamePart(name) ||
    normalizeName(name).includes('authorization')
  );
}

function isSensitiveQueryKey(name: string): boolean {
  const lower = name.toLowerCase();
  return SENSITIVE_QUERY_KEYS.some((sensitive) => lower.includes(sensitive));
}

function isSensitiveBodyKey(name: string): boolean {
  if (hasSensitiveNamePart(name)) return true;
  // Covers nested form names such as `user[pwd]` as well as plain keys.
  return [name, ...name.split(/[[\].]+/)].some((part) => SENSITIVE_BODY_KEYS.has(normalizeName(part)));
}

function decodeFormName(name: string): string {
  try {
    return decodeURIComponent(name.replace(/\+/g, ' '));
  } catch {
    return name;
  }
}

/** Redacts sensitive `key=value` pairs that follow `?`, `&` or `#` anywhere in the text. */
function redactUrlParamsInText(text: string): string {
  return text.replace(/([?&#])([^=&?#\s]+)=([^&#\s"'<>,;]*)/g, (match, separator, key) =>
    isSensitiveQueryKey(decodeFormName(key)) ? `${separator}${key}=[REDACTED]` : match
  );
}

export function redactHeaders(
  headers: Record<string, string> | undefined,
  enabled = true
): Record<string, string> | undefined {
  if (!headers) return undefined;
  if (!enabled) return headers;

  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    // Headers such as Referer and Location carry URLs, so check their parameters too.
    sanitized[key] = isSensitiveHeader(key) ? '[REDACTED]' : redactString(redactUrlParamsInText(value));
  }
  return sanitized;
}

export function redactUrl(rawUrl: string, enabled = true): string {
  if (!enabled) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    let modified = false;
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (isSensitiveQueryKey(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
        modified = true;
      }
    }
    const cleanHash = redactUrlParamsInText(parsed.hash);
    if (cleanHash !== parsed.hash) {
      parsed.hash = cleanHash;
      modified = true;
    }
    return modified ? parsed.toString() : rawUrl;
  } catch {
    return redactString(redactUrlParamsInText(rawUrl));
  }
}

export function redactString(input: string): string {
  let output = input;
  for (const pattern of TOKEN_PATTERNS) {
    output = output.replace(pattern, '[REDACTED_TOKEN]');
  }
  return output;
}

function redactObjectDeep(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(redactObjectDeep);
  }
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = isSensitiveBodyKey(k) ? '[REDACTED]' : redactObjectDeep(v);
    }
    return out;
  }
  if (typeof obj === 'string') {
    return redactString(obj);
  }
  return obj;
}

const FORM_BODY_START = /^\s*[^\s=<>{}()"';]{1,200}=/;
const MULTIPART_BODY_START = /^\s*--\S/;
const MULTIPART_FIELD =
  /(\bname="([^"\r\n]*)"[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n)([\s\S]*?)(?=\r?\n--)/g;
const QUOTED_JSON_PAIR =
  /"([^"\\]{1,128})"(\s*:\s*)("[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d[\d.eE+-]*)/g;

/** Redacts bodies that are not a single valid JSON document. */
function redactTextBody(body: string): string {
  let output = body;
  if (FORM_BODY_START.test(output)) {
    output = output
      .split('&')
      .map((pair) => {
        const eq = pair.indexOf('=');
        if (eq === -1) return pair;
        const key = pair.slice(0, eq);
        return isSensitiveBodyKey(decodeFormName(key)) ? `${key}=[REDACTED]` : pair;
      })
      .join('&');
  }
  if (MULTIPART_BODY_START.test(output)) {
    output = output.replace(MULTIPART_FIELD, (match, head, name) =>
      isSensitiveBodyKey(name) ? `${head}[REDACTED]` : match
    );
  }
  // JSON fragments: newline-delimited JSON, anti-hijacking prefixes, inline page data.
  output = output.replace(QUOTED_JSON_PAIR, (match, key, colon) =>
    isSensitiveBodyKey(key) ? `"${key}"${colon}"[REDACTED]"` : match
  );
  return redactString(output);
}

function truncateBody(body: string, maxBytes: number, originalLength: number): string {
  return body.length > maxBytes
    ? `${body.slice(0, maxBytes)}\n...[TRUNCATED (${originalLength} chars)]`
    : body;
}

export function redactBody(rawBody: string | undefined, maxBytes = 256 * 1024, redactEnabled = true): string | undefined {
  if (!rawBody) return undefined;
  if (!redactEnabled) return truncateBody(rawBody, maxBytes, rawBody.length);

  // Redact before truncating: a body that has been cut is no longer valid JSON,
  // and a cut token no longer matches its pattern.
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return truncateBody(redactTextBody(rawBody), maxBytes, rawBody.length);
  }

  const redacted = redactObjectDeep(parsed);
  return rawBody.length > maxBytes
    ? truncateBody(JSON.stringify(redacted), maxBytes, rawBody.length)
    : JSON.stringify(redacted, null, 2);
}

export function isDomainBlocked(url: string, blockedDomains: string[]): boolean {
  if (!blockedDomains.length) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return blockedDomains.some((domain) => {
      const clean = domain.trim().toLowerCase();
      return clean && (hostname === clean || hostname.endsWith(`.${clean}`));
    });
  } catch {
    return false;
  }
}
