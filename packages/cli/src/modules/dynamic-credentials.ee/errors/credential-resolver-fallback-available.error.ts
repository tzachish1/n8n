import { CredentialResolverDataNotFoundError } from '@n8n/decorators';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';

const fallbackCredentialIdByData = new WeakMap<ICredentialDataDecryptedObject, string>();

/**
 * Records that `data` was loaded from `fallbackCredentialId` rather than the
 * caller's own dynamic credential entry.
 */
export function markFallbackCredentialData(
	data: ICredentialDataDecryptedObject,
	fallbackCredentialId: string,
): ICredentialDataDecryptedObject {
	fallbackCredentialIdByData.set(data, fallbackCredentialId);
	return data;
}

/** Returns the fallback credential ID that produced `data`, if any. */
export function getFallbackCredentialId(data: ICredentialDataDecryptedObject): string | undefined {
	return fallbackCredentialIdByData.get(data);
}

/**
 * A resolver miss for a resolved identity whose resolver has a fallback credential.
 * The caller decides when to load the fallback, so it can first try to seed the
 * caller's own entry. Code that only handles misses treats this error as a miss.
 */
export class CredentialResolverFallbackAvailableError extends CredentialResolverDataNotFoundError {
	constructor(readonly loadFallback: () => Promise<ICredentialDataDecryptedObject>) {
		super();
		this.name = 'CredentialResolverFallbackAvailableError';
	}
}
