import assert from 'node:assert/strict';
import { isIP } from 'node:net';

/** Return one canonical origin, before discovery or credentials can be sent. */
export function normalizeApiOrigin(
  value: string,
  allowInsecureHttp = false
): string {
  assert(
    /^https?:\/\/[^/?#\\\s]+\/?$/.test(value),
    'API URL must be an HTTP(S) origin without path, query, fragment or whitespace.'
  );
  const parsed = new URL(value);
  assert(
    !parsed.username &&
      !parsed.password &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash,
    'API URL must not contain credentials, path, query or fragment.'
  );
  const loopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]' ||
    (isIP(parsed.hostname) === 4 && parsed.hostname.startsWith('127.'));
  assert(
    parsed.protocol === 'https:' || loopback || allowInsecureHttp,
    'Non-loopback HTTP requires explicit --allow-insecure-http; credentials would be sent without TLS.'
  );
  return parsed.origin;
}

/** Actual server IDs are lowercase ULIDs followed by the user type suffix. */
export function validateInvitedUserId(
  value: unknown,
  seen: Set<string>
): asserts value is string {
  assert(
    typeof value === 'string' && /^[0-7][0-9a-hjkmnp-tv-z]{25}us$/.test(value),
    'Invalid invitation user ID; stopping before group operations.'
  );
  assert(
    !seen.has(value),
    'Duplicate invitation user ID across records/chunks; stopping before group operations.'
  );
  seen.add(value);
}
