import type { ICredentialContext } from 'n8n-workflow';

import type { CredentialResolveMetadata } from './credential-resolution-provider.interface';

/** Why a lazy-seed attempt stopped before performing a token exchange. */
export type LazySeedSkipReason =
	| 'lazy_seed_disabled'
	| 'lazy_seed_resolver_not_opted_in'
	| 'lazy_seed_token_audience_mismatch'
	| 'lazy_seed_token_issuer_mismatch'
	| 'lazy_seed_negative_cache_hit'
	| 'lazy_seed_user_not_provisioned';

export type LazySeedResult =
	| { seeded: true }
	| { seeded: false; reason: LazySeedSkipReason | 'lazy_seed_obo_failed' };

export type LazySeedRequest = {
	context: ICredentialContext;
	credentialsResolveMetadata: CredentialResolveMetadata;
	resolverId: string;
};

/**
 * Seam consumed by `DynamicCredentialService` after a resolver miss
 * (`CredentialResolverDataNotFoundError`). Implementations decide whether the inbound
 * identity can be seeded server-side and persist the tokens through
 * `OauthService.saveDynamicCredential`.
 *
 * Implementations must never throw: every outcome is a `LazySeedResult` so the caller
 * can decide whether to retry resolution.
 */
export interface ILazySeedProvider {
	/** Cheap guard called before each potential attempt. */
	isEnabled(): boolean;

	/** Cheap pre-check that keeps the hot path free of seeding work that cannot succeed. */
	isCandidate(request: LazySeedRequest): boolean;

	/**
	 * Attempts a seed. `{ seeded: true }` means the caller may retry resolution once.
	 * Must be safe to call concurrently for the same subject.
	 */
	tryLazySeed(request: LazySeedRequest): Promise<LazySeedResult>;
}
