import { createHash } from 'node:crypto';

/**
 * Log-safe stand-in for `ICredentialContext.identity`, which for OAuth resolvers is the
 * raw bearer token. Returns the first 12 hex chars of its SHA-256 so log lines stay
 * correlatable without leaking a replayable token; empty input yields `undefined`.
 */
export function fingerprintIdentity(value?: string): string | undefined {
	if (!value) return undefined;
	return createHash('sha256').update(value).digest('hex').slice(0, 12);
}
