// Removes personal and payment data from order JSON before anything is written to disk.
// Matching is by key name, so new integration attributes (c_ge*, c_braintree*, …) are covered
// as long as their names say what they hold.

const PII_KEY =
  /email|phone|name|address|street|city|postal|zip|holder|remoteHost|masked|lastDigits|token|customerId|customerNo|ip$|ipaddress|useragent|birthday|company|suite|postBox|bin$|fingerprint|paymentData|payer|gclid|sessionId|barcode/i;

/** Long values (tax JSON, gateway logs) are replaced by their length to keep files small. */
const MAX_STRING = 200;

export function redact(value: unknown, key = ''): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') {
    // Keep empty values empty, so "missing" stays detectable after redaction.
    if (value === '') return value;
    if (PII_KEY.test(key)) return '[redacted]';
    if (typeof value === 'string' && value.length > MAX_STRING) return `[${value.length} chars]`;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, key));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
}
