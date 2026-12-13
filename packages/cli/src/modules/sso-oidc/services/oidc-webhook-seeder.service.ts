import { Logger } from '@n8n/backend-common';
import { EventService } from '@n8n/backend-services';
import { GlobalConfig } from '@n8n/config';
import {
	AuthIdentityRepository,
	CredentialsRepository,
	GLOBAL_MEMBER_ROLE,
	isPerson,
	isValidEmail,
	type Person,
	PersonRepository,
} from '@n8n/db';
import { Service } from '@n8n/di';
import { isRecord } from '@n8n/utils/is-record';
import type { IDataObject } from 'n8n-workflow';

import type {
	ILazySeedProvider,
	LazySeedRequest,
	LazySeedResult,
	LazySeedSkipReason,
} from '@/credentials/lazy-seed-provider.interface';
import { OauthService } from '@/oauth/oauth.service';

import { OidcService } from '../oidc.service.ee';
import {
	GraphTokenExchanger,
	type GraphTokenExchangeResponse,
} from './graph-token-exchanger.service';

/** Bounds the memory that failures of many distinct subjects can use. */
const NEGATIVE_CACHE_MAX_ENTRIES = 10_000;

type JwtClaims = Record<string, unknown>;

type SeedAttempt = {
	bearer: string;
	credentialId: string;
	resolverId: string;
	claims: JwtClaims;
	subject: string;
};

/** Reads a JWT payload without verifying it; `undefined` unless it is a JWT with an object payload. */
function decodeJwtPayload(token: string): JwtClaims | undefined {
	const parts = token.split('.');
	if (parts.length !== 3) return undefined;
	try {
		const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
		return isRecord(payload) ? payload : undefined;
	} catch {
		return undefined;
	}
}

function stringClaim(claims: JwtClaims, name: string): string | undefined {
	const value = claims[name];
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Entra issues v2 tokens for `api://<clientId>` scopes with either form as `aud`. */
function matchesAudience(aud: unknown, clientId: string): boolean {
	if (!clientId) return false;
	const expected = new Set([clientId, `api://${clientId}`]);
	const audiences: unknown[] = Array.isArray(aud) ? aud : [aud];
	return audiences.some((value) => typeof value === 'string' && expected.has(value));
}

function emailFromClaim(claims: JwtClaims, name: string): string | undefined {
	const email = stringClaim(claims, name)?.toLowerCase();
	return email && isValidEmail(email) ? email : undefined;
}

/** Joins an error's `cause` chain, since storage errors wrap the useful root cause. */
function unwrapErrorMessage(error: unknown): string {
	const messages: string[] = [];
	let current: unknown = error;
	// Bounded so a self-referencing `cause` cannot loop.
	for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth++) {
		if (!(current instanceof Error)) {
			messages.push(String(current));
			break;
		}
		if (current.message) messages.push(current.message);
		current = current.cause;
	}
	return messages.length > 0 ? messages.join(' → ') : 'unknown error';
}

/**
 * Lazy-seed provider: when a resolver has no stored data for a webhook caller,
 * exchanges the caller's bearer On-Behalf-Of for a Graph token and stores it, so
 * the resolver's single retry succeeds.
 *
 * The resolver validated the bearer before reporting the miss; the unverified
 * decode here only pins audience and issuer and reads profile claims. Outcomes
 * are returned, never thrown. A singleflight per subject and credential plus a
 * negative cache keep a failing caller from stampeding the IdP.
 */
@Service()
export class OidcWebhookSeederService implements ILazySeedProvider {
	private readonly inFlight = new Map<string, Promise<LazySeedResult>>();

	private readonly negativeCache = new Map<string, number>();

	constructor(
		private readonly globalConfig: GlobalConfig,
		private readonly graphTokenExchanger: GraphTokenExchanger,
		private readonly oauthService: OauthService,
		private readonly credentialsRepository: CredentialsRepository,
		private readonly authIdentityRepository: AuthIdentityRepository,
		private readonly personRepository: PersonRepository,
		private readonly eventService: EventService,
		private readonly logger: Logger,
		private readonly oidcService: OidcService,
	) {}

	isEnabled(): boolean {
		return this.globalConfig.sso.oidc.graphLazySeedEnabled;
	}

	isCandidate(request: LazySeedRequest): boolean {
		return request.context.identity.length > 0 && request.resolverId.length > 0;
	}

	async tryLazySeed(request: LazySeedRequest): Promise<LazySeedResult> {
		const { context, credentialsResolveMetadata, resolverId } = request;
		const credentialId = credentialsResolveMetadata.id;
		const skip = (reason: LazySeedSkipReason, subject?: string): LazySeedResult => {
			this.eventService.emit('oidc-graph-token-lazy-seed-skipped', {
				subject,
				credentialId,
				resolverId,
				reason,
			});
			return { seeded: false, reason };
		};

		if (!this.isEnabled()) return skip('lazy_seed_disabled');

		const bearer = context.identity;
		const claims = decodeJwtPayload(bearer);
		const subject = claims && (stringClaim(claims, 'sub') ?? stringClaim(claims, 'oid'));
		if (!claims || !subject) {
			this.logger.debug('OIDC Graph lazy-seed: inbound bearer is not a JWT with a subject', {
				credentialId,
				resolverId,
			});
			return skip('lazy_seed_token_audience_mismatch');
		}

		const { clientId } = this.oidcService.getLazySeedRuntimeConfig();
		if (!matchesAudience(claims.aud, clientId)) {
			this.logger.debug('OIDC Graph lazy-seed: bearer audience is not the n8n app', {
				credentialId,
				resolverId,
				subject,
			});
			return skip('lazy_seed_token_audience_mismatch', subject);
		}

		const expectedIssuer = await this.oidcService.getLazySeedExpectedIssuer();
		if (!expectedIssuer || claims.iss !== expectedIssuer) {
			this.logger.debug('OIDC Graph lazy-seed: bearer issuer is not the configured IdP', {
				credentialId,
				resolverId,
				subject,
				expectedIssuer,
				actualIssuer: claims.iss,
			});
			return skip('lazy_seed_token_issuer_mismatch', subject);
		}

		const optedInResolvers = await this.oidcService.getOptedInResolverIds();
		if (!optedInResolvers.has(resolverId)) {
			this.logger.debug('OIDC Graph lazy-seed: resolver did not opt in to OIDC seeding', {
				credentialId,
				resolverId,
				subject,
			});
			return skip('lazy_seed_resolver_not_opted_in', subject);
		}

		const cacheKey = `${subject}::${credentialId}::${resolverId}`;
		const cachedUntil = this.negativeCache.get(cacheKey);
		if (cachedUntil !== undefined) {
			if (cachedUntil > Date.now()) return skip('lazy_seed_negative_cache_hit', subject);
			this.negativeCache.delete(cacheKey);
		}

		const inFlight = this.inFlight.get(cacheKey);
		if (inFlight) return await inFlight;

		const attempt = this.runSeedPipeline({ bearer, credentialId, resolverId, claims, subject });
		this.inFlight.set(cacheKey, attempt);
		try {
			const result = await attempt;
			if (!result.seeded) this.rememberFailure(cacheKey);
			return result;
		} finally {
			this.inFlight.delete(cacheKey);
		}
	}

	/**
	 * Every entry has the same TTL, so the order of insertion is also the order of
	 * expiry. When the cache is full, the entry that expires first goes.
	 */
	private rememberFailure(cacheKey: string): void {
		this.negativeCache.delete(cacheKey);
		if (this.negativeCache.size >= NEGATIVE_CACHE_MAX_ENTRIES) {
			const oldest = this.negativeCache.keys().next();
			if (!oldest.done) this.negativeCache.delete(oldest.value);
		}
		this.negativeCache.set(
			cacheKey,
			Date.now() + this.globalConfig.sso.oidc.graphLazySeedNegativeCacheTtlMs,
		);
	}

	/**
	 * The IdP must accept the bearer in the On-Behalf-Of exchange before the pipeline
	 * links or provisions an account for its subject. The decode above does not check
	 * the signature, so the exchange is the first step that proves the token.
	 */
	private async runSeedPipeline(attempt: SeedAttempt): Promise<LazySeedResult> {
		const { bearer, credentialId, resolverId, claims, subject } = attempt;
		const fail = (errorMessage: string, userId?: string): LazySeedResult => {
			this.eventService.emit('oidc-graph-token-lazy-seed-failed', {
				userId,
				subject,
				credentialId,
				resolverId,
				errorMessage,
			});
			return { seeded: false, reason: 'lazy_seed_obo_failed' };
		};
		const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

		try {
			await this.oidcService.assertClaimsAllowedToSignIn(claims);
		} catch (error) {
			this.logger.warn('OIDC Graph lazy-seed: the login rules do not allow this subject', {
				credentialId,
				resolverId,
				subject,
				errorMessage: errorText(error),
			});
			return fail(errorText(error));
		}

		const [credential] = await this.credentialsRepository.findResolvableByIds([credentialId]);
		if (!credential) {
			this.logger.warn('OIDC Graph lazy-seed: credential is missing or no longer resolvable', {
				credentialId,
				resolverId,
				subject,
			});
			return fail(`Credential ${credentialId} not found at lazy-seed time`);
		}

		const { clientId, clientSecret } = this.oidcService.getLazySeedRuntimeConfig();
		const compatibility = await this.oidcService.checkGraphSeedCompatibility(credential, clientId);
		if (!compatibility.compatible) {
			this.logger.warn('OIDC Graph lazy-seed: skipping incompatible credential', {
				credentialId,
				credentialType: credential.type,
				resolverId,
				subject,
				reason: compatibility.reason,
			});
			return fail(
				`Credential ${credentialId} is not compatible with OIDC Graph seeding (${compatibility.reason})`,
			);
		}

		let graphTokens: GraphTokenExchangeResponse | null;
		try {
			graphTokens = await this.graphTokenExchanger.exchange({
				subject,
				clientId,
				clientSecret,
				userAccessToken: bearer,
				resolveTokenEndpoint: async () => await this.oidcService.getLazySeedTokenEndpoint(),
			});
		} catch (error) {
			return fail(errorText(error));
		}
		if (!graphTokens) return fail('OBO exchange returned no tokens');
		if (!graphTokens.refresh_token) return fail('OBO exchange omitted refresh_token');

		let resolved: { user: Person; provisioned: boolean } | undefined;
		try {
			resolved = await this.resolveOrProvisionUser(subject, claims);
		} catch (error) {
			this.logger.warn('OIDC Graph lazy-seed: failed to resolve or provision user', {
				credentialId,
				resolverId,
				subject,
				errorMessage: errorText(error),
			});
			return fail(errorText(error));
		}

		if (!resolved) {
			this.eventService.emit('oidc-graph-token-lazy-seed-skipped', {
				subject,
				credentialId,
				resolverId,
				reason: 'lazy_seed_user_not_provisioned',
			});
			return { seeded: false, reason: 'lazy_seed_user_not_provisioned' };
		}
		const { user, provisioned } = resolved;

		const oauthTokenData: IDataObject = {
			access_token: graphTokens.access_token,
			token_type: 'Bearer',
			expires_in: graphTokens.expires_in ?? 3599,
		};
		if (graphTokens.refresh_token) oauthTokenData.refresh_token = graphTokens.refresh_token;

		try {
			// The bearer is the identity the resolver already accepted for this caller.
			await this.oauthService.saveDynamicCredential(
				credential,
				{ oauthTokenData },
				bearer,
				resolverId,
				{ source: 'oidc-webhook-lazy-seed', enrolledAt: Date.now(), userId: user.id, subject },
			);
		} catch (error) {
			const errorMessage = unwrapErrorMessage(error);
			this.logger.warn('OIDC Graph lazy-seed: failed to store the seeded credential', {
				credentialId,
				resolverId,
				subject,
				userId: user.id,
				errorMessage,
			});
			return fail(errorMessage, user.id);
		}

		this.eventService.emit('oidc-graph-token-lazy-seeded', {
			userId: user.id,
			subject,
			resolverId,
			credentialId,
			credentialType: credential.type,
			userProvisioned: provisioned,
		});
		this.logger.info('OIDC Graph lazy-seed: credential populated via webhook', {
			userId: user.id,
			credentialId,
			credentialType: credential.type,
			resolverId,
			subject,
			userProvisioned: provisioned,
		});
		return { seeded: true };
	}

	/**
	 * Resolves the bearer's subject to its linked person, linking or provisioning
	 * one under the same rules as an interactive OIDC login when
	 * `graphLazySeedProvisionUser` is on and OIDC login is enabled.
	 * `undefined` means no usable account.
	 */
	private async resolveOrProvisionUser(
		subject: string,
		claims: JwtClaims,
	): Promise<{ user: Person; provisioned: boolean } | undefined> {
		const identity = await this.authIdentityRepository.findByProviderIdWithUser(subject, 'oidc');
		if (identity) {
			if (isPerson(identity.user)) return { user: identity.user, provisioned: false };
			this.logger.warn(
				'OIDC Graph lazy-seed: subject is linked to an account that is not a person',
				{ subject },
			);
			return undefined;
		}

		if (!this.globalConfig.sso.oidc.graphLazySeedProvisionUser) return undefined;

		if (!this.oidcService.isLoginEnabled()) {
			this.logger.warn(
				'OIDC Graph lazy-seed: not linking or provisioning a user; OIDC login is not enabled',
				{ subject },
			);
			return undefined;
		}

		const emailClaim = emailFromClaim(claims, 'email');
		const email = emailClaim ?? emailFromClaim(claims, 'preferred_username');
		if (!email) {
			this.logger.warn(
				'OIDC Graph lazy-seed: cannot provision a user; bearer has no usable email',
				{ subject },
			);
			return undefined;
		}

		const existing = await this.personRepository.findByEmailWithAuthIdentities(email);
		if (existing) {
			// An interactive login links on the email claim only, and only when the IdP vouches for it.
			if (email !== emailClaim) {
				this.logger.warn(
					'OIDC Graph lazy-seed: not linking an existing account; bearer has no email claim',
					{ subject },
				);
				return undefined;
			}
			if (!this.oidcService.isEmailVerifiedForLinking(claims.email_verified)) {
				this.logger.warn(
					'OIDC Graph lazy-seed: not linking an existing account; email unverified',
					{ subject },
				);
				return undefined;
			}
			await this.authIdentityRepository.save(
				this.authIdentityRepository.create({
					providerId: subject,
					providerType: 'oidc',
					userId: existing.id,
				}),
			);
			return { user: existing, provisioned: false };
		}

		const created = await this.personRepository.createPersonWithProjectAndAuthIdentity(
			{
				firstName: stringClaim(claims, 'given_name'),
				lastName: stringClaim(claims, 'family_name'),
				email,
				authIdentities: [],
				role: GLOBAL_MEMBER_ROLE,
				password: 'no password set',
			},
			{ providerId: subject, providerType: 'oidc' },
		);
		this.logger.info('OIDC Graph lazy-seed: provisioned a user from the webhook bearer', {
			userId: created.id,
			subject,
		});
		return { user: created, provisioned: true };
	}
}
