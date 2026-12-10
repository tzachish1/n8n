import { CredentialResolverDataNotFoundError } from '@n8n/decorators';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';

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
