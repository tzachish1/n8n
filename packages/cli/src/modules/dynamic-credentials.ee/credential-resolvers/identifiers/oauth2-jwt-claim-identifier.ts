import { Logger } from '@n8n/backend-common';
import { Time } from '@n8n/constants';
import { Service } from '@n8n/di';
import type { JSONWebKeySet, JWTPayload } from 'jose';
import type { ICredentialContext } from 'n8n-workflow';
import { z } from 'zod';

import { CacheService } from '@n8n/backend-services';

import { IdentifierValidationError, ITokenIdentifier } from './identifier-interface';
import { OAuth2MetadataHttpClient } from './oauth2-metadata-http-client';
import { assertAudience, OAuth2OptionsSchema, sha256 } from './oauth2-utils';

// Cap at 5 minutes to ensure periodic revalidation
const MAX_TOKEN_CACHE_TIMEOUT = 5 * Time.minutes.toMilliseconds;
const DEFAULT_CACHE_TIMEOUT = 60 * Time.seconds.toMilliseconds;

/** Shortest interval between key-set refreshes triggered by an unknown key id. */
const JWKS_REFRESH_COOLDOWN = 30 * Time.seconds.toMilliseconds;

/**
 * Verifies the caller's JWT locally against the issuer's published keys and reads
 * the subject from the verified payload, with no UserInfo or introspection round
 * trip. Meant for API-audience access tokens (e.g. Entra `api://<client>/...`) that
 * the IdP rejects at UserInfo and does not support introspecting.
 */
export const OAuth2JwtClaimOptionsSchema = z.object({
	...OAuth2OptionsSchema.shape,
	validation: z.literal('oauth2-jwt-claim'),
	/** Earlier name of `expectedAudience`, still present in stored resolver configs. */
	audience: z.string().trim().optional(),
});

/**
 * Unlike the other validation methods the audience is mandatory here: the signature
 * alone only proves the token came from the tenant, not that it was issued for n8n.
 */
const JwtClaimOptionsWithAudienceSchema = OAuth2JwtClaimOptionsSchema.transform(
	({ audience, ...options }, ctx) => {
		const expectedAudience = options.expectedAudience ?? (audience || undefined);
		if (!expectedAudience) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ['expectedAudience'],
				message: 'Expected audience is required for JWT claim validation',
			});
			return z.NEVER;
		}
		return { ...options, expectedAudience };
	},
);

type OAuth2JwtClaimOptions = z.infer<typeof JwtClaimOptionsWithAudienceSchema>;

const OAuth2MetadataSchema = z.object({
	issuer: z.string().url(),
	jwks_uri: z.string().url(),
});

type OAuth2Metadata = z.infer<typeof OAuth2MetadataSchema>;

function isJwks(value: unknown): value is JSONWebKeySet {
	return (
		typeof value === 'object' &&
		value !== null &&
		'keys' in value &&
		Array.isArray(value.keys) &&
		value.keys.length > 0
	);
}

const JwksSchema = z.custom<JSONWebKeySet>(isJwks, { message: 'Invalid JWKS format' });

function joseErrorCode(error: unknown): unknown {
	return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

/** Maps jose failures to short, log-safe reasons that operators can act on. */
function classifyJoseError(error: unknown): string {
	switch (joseErrorCode(error)) {
		case 'ERR_JWT_EXPIRED':
			return 'token_expired';
		case 'ERR_JWT_CLAIM_VALIDATION_FAILED': {
			const claim =
				typeof error === 'object' && error !== null && 'claim' in error ? error.claim : undefined;
			return `claim_mismatch:${typeof claim === 'string' ? claim : 'unknown'}`;
		}
		case 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED':
			return 'bad_signature';
		case 'ERR_JWKS_NO_MATCHING_KEY':
			return 'unknown_kid';
		case 'ERR_JWS_INVALID':
		case 'ERR_JWT_INVALID':
			return 'malformed_jwt';
		default:
			return 'unknown_error';
	}
}

const CACHE_PREFIX = 'oauth2-jwt-claim-identifier';

@Service()
export class OAuth2JwtClaimIdentifier implements ITokenIdentifier {
	/** Key-set refreshes currently in flight, keyed by `jwks_uri`. */
	private readonly jwksRefreshes = new Map<string, Promise<JSONWebKeySet | undefined>>();

	constructor(
		private readonly logger: Logger,
		private readonly cache: CacheService,
		private readonly http: OAuth2MetadataHttpClient,
	) {}

	async validateOptions(identifierOptions: Record<string, unknown>): Promise<void> {
		const options = this.parseOptions(identifierOptions);

		try {
			await this.fetchMetadata(options, true);
		} catch (error) {
			if (error instanceof IdentifierValidationError) {
				throw error;
			}
			this.logger.error(`Failed to reach OAuth2 metadata URL ${options.metadataUri}`, {
				error,
			});
			throw new IdentifierValidationError(
				`Could not reach metadata URL: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	}

	async resolve(
		context: ICredentialContext,
		identifierOptions: Record<string, unknown>,
	): Promise<string> {
		const options = this.parseOptions(identifierOptions);
		const metadata = await this.fetchMetadata(options);

		const hashedToken = sha256(context.identity);

		// Fold the options that decide the subject into the key, so a reconfigured
		// resolver cannot keep serving subjects cached under its previous settings.
		const optionsFingerprint = sha256(`${options.subjectClaim}:${options.expectedAudience}`);
		const identifierCacheKey = `${CACHE_PREFIX}:subject:${metadata.issuer}:${optionsFingerprint}:${hashedToken}`;
		const cached = await this.cache.get<string>(identifierCacheKey);
		if (cached) {
			return cached;
		}

		const payload = await this.verifyToken(metadata, context.identity, options.expectedAudience);
		const subject = this.extractSubject(payload, options.subjectClaim);

		// `??`, not truthiness: a zero TTL means the token is spent.
		const ttl = this.cacheTtlFor(payload.exp) ?? DEFAULT_CACHE_TIMEOUT;
		if (ttl > 0) {
			await this.cache.set(identifierCacheKey, subject, ttl);
		}
		return subject;
	}

	// ------------------------ Private Methods ----------------------- //

	private parseOptions(options: Record<string, unknown>): OAuth2JwtClaimOptions {
		try {
			return JwtClaimOptionsWithAudienceSchema.parse(options);
		} catch (error) {
			this.logger.error('Invalid OAuth2 identifier options', { error });
			throw new IdentifierValidationError('Invalid OAuth2 identifier options', {
				cause: error,
			});
		}
	}

	private async fetchMetadata(
		options: OAuth2JwtClaimOptions,
		skipCache: boolean = false,
	): Promise<OAuth2Metadata> {
		return await this.http.fetchMetadata(OAuth2MetadataSchema, {
			metadataUri: options.metadataUri,
			cachePrefix: CACHE_PREFIX,
			skipCache,
		});
	}

	/** `jwks_uri` is third-party controlled, so it goes through the SSRF-guarded client. */
	private async fetchJwks(jwksUri: string, forceRefresh = false): Promise<JSONWebKeySet> {
		return await this.http.fetchMetadata(JwksSchema, {
			metadataUri: jwksUri,
			cachePrefix: `${CACHE_PREFIX}:jwks`,
			skipCache: false,
			forceRefresh,
		});
	}

	private async verifyToken(
		metadata: OAuth2Metadata,
		token: string,
		expectedAudience: string,
	): Promise<JWTPayload> {
		const { createLocalJWKSet, jwtVerify } = await import('jose');

		const verify = async (jwks: JSONWebKeySet) =>
			(await jwtVerify(token, createLocalJWKSet(jwks), { issuer: metadata.issuer })).payload;

		const jwks = await this.fetchJwks(metadata.jwks_uri);

		let payload: JWTPayload;
		try {
			payload = await verify(jwks);
		} catch (error) {
			if (joseErrorCode(error) !== 'ERR_JWKS_NO_MATCHING_KEY') {
				throw this.verificationFailed(error);
			}

			// A key set cached before the issuer rotated its keys has no entry for the new
			// `kid`. Refetch once so a rotation does not black out verification until the
			// cached copy expires.
			let refreshed: JSONWebKeySet | undefined;
			try {
				refreshed = await this.refreshJwks(metadata.jwks_uri);
			} catch (refreshError) {
				this.logger.error('Failed to refresh the key set', { error: refreshError });
				throw new IdentifierValidationError('JWT verification failed: unknown_kid', {
					cause: refreshError,
				});
			}
			if (!refreshed) {
				throw this.verificationFailed(error);
			}

			try {
				payload = await verify(refreshed);
			} catch (retryError) {
				throw this.verificationFailed(retryError);
			}
		}

		// Outside the retry, so an audience failure is never relabelled as a signature failure.
		assertAudience(payload, expectedAudience);
		return payload;
	}

	private verificationFailed(error: unknown): IdentifierValidationError {
		const reason = classifyJoseError(error);
		this.logger.error('JWT verification failed', {
			reason,
			error: error instanceof Error ? error.message : String(error),
		});
		return new IdentifierValidationError(`JWT verification failed: ${reason}`, { cause: error });
	}

	/**
	 * Refetches the key set at most once per cooldown, since the key lookup happens
	 * before any signature check and is therefore reachable with an unauthenticated
	 * token. Concurrent callers for the same `jwks_uri` share one request.
	 *
	 * @returns the refreshed key set, or undefined when the cooldown is already held.
	 */
	private async refreshJwks(jwksUri: string): Promise<JSONWebKeySet | undefined> {
		const inFlight = this.jwksRefreshes.get(jwksUri);
		if (inFlight) {
			return await inFlight;
		}

		const refresh = this.claimAndFetchJwks(jwksUri);
		this.jwksRefreshes.set(jwksUri, refresh);
		try {
			return await refresh;
		} finally {
			this.jwksRefreshes.delete(jwksUri);
		}
	}

	private async claimAndFetchJwks(jwksUri: string): Promise<JSONWebKeySet | undefined> {
		const cooldownKey = `${CACHE_PREFIX}:jwks-refresh:${jwksUri}`;
		if (await this.cache.get<boolean>(cooldownKey)) {
			return undefined;
		}
		await this.cache.set(cooldownKey, true, JWKS_REFRESH_COOLDOWN);
		return await this.fetchJwks(jwksUri, true);
	}

	private extractSubject(payload: JWTPayload, subjectClaim: string): string {
		const value = payload[subjectClaim];
		if ((typeof value === 'string' && value !== '') || typeof value === 'number') {
			const subject = String(value);
			this.logger.debug('JWT verified successfully', { subject });
			return subject;
		}

		this.logger.error(`JWT missing subject claim (${subjectClaim})`);
		throw new IdentifierValidationError(`JWT missing subject claim (${subjectClaim})`);
	}

	/** A cached subject is served without re-verification, so it never outlives `exp`. */
	private cacheTtlFor(exp: unknown): number | undefined {
		if (typeof exp !== 'number') {
			return undefined;
		}

		return Math.min(Math.max(exp * 1000 - Date.now(), 0), MAX_TOKEN_CACHE_TIMEOUT);
	}
}
