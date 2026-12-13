import type { EventService } from '@n8n/backend-services';
import { mockLogger } from '@n8n/backend-test-utils';
import type { GlobalConfig } from '@n8n/config';
import {
	AuthIdentity,
	type AuthIdentityRepository,
	type CredentialsEntity,
	type CredentialsRepository,
	Person,
	type PersonRepository,
	ServiceAccount,
} from '@n8n/db';
import { ForbiddenError } from '@n8n/errors';
import { mock, type MockProxy } from 'vitest-mock-extended';

import type { CredentialResolveMetadata } from '@/credentials/credential-resolution-provider.interface';
import type { LazySeedRequest } from '@/credentials/lazy-seed-provider.interface';
import type { OauthService } from '@/oauth/oauth.service';

import type { OidcService } from '../../oidc.service.ee';
import type { GraphTokenExchanger } from '../graph-token-exchanger.service';
import { OidcWebhookSeederService } from '../oidc-webhook-seeder.service';

/** The seeder does not verify signatures; the resolver already did. */
function encodeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
	const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
	return `${header}.${body}.sig`;
}

const ISSUER = 'https://login.example.com/tenant-id/v2.0';
const CLIENT_ID = 'n8n-app-client-id';
const SUBJECT = 'subject-guid-abc';
const CREDENTIAL_ID = 'cred-id-123';
const RESOLVER_ID = 'resolver-id-xyz';
const CREDENTIAL_TYPE = 'microsoftOutlookOAuth2Api';

const validClaims = {
	sub: SUBJECT,
	iss: ISSUER,
	aud: CLIENT_ID,
	email: 'User@Example.com',
	given_name: 'Test',
	family_name: 'User',
};

const buildRequest = (identity = encodeJwt(validClaims), resolverId = RESOLVER_ID) =>
	({
		context: { version: 1, identity },
		credentialsResolveMetadata: {
			id: CREDENTIAL_ID,
			name: 'Microsoft Outlook account',
			type: CREDENTIAL_TYPE,
			isResolvable: true,
		} as CredentialResolveMetadata,
		resolverId,
	}) satisfies LazySeedRequest;

const person = (id: string) => Object.assign(new Person(), { id, email: 'user@example.com' });

const graphTokens = {
	access_token: 'graph-access-token',
	refresh_token: 'graph-refresh-token',
	expires_in: 3599,
};

describe('OidcWebhookSeederService', () => {
	let globalConfig: GlobalConfig;
	let graphTokenExchanger: MockProxy<GraphTokenExchanger>;
	let oauthService: MockProxy<OauthService>;
	let credentialsRepository: MockProxy<CredentialsRepository>;
	let authIdentityRepository: MockProxy<AuthIdentityRepository>;
	let personRepository: MockProxy<PersonRepository>;
	let eventService: MockProxy<EventService>;
	let oidcService: MockProxy<OidcService>;
	const logger = mockLogger();
	let service: OidcWebhookSeederService;

	const linkedTo = (user: Person | ServiceAccount) =>
		authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(
			AuthIdentity.create(user, SUBJECT, 'oidc'),
		);

	const expectNoSeed = () => {
		expect(graphTokenExchanger.exchange).not.toHaveBeenCalled();
		expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
	};

	const expectNoAccountChange = () => {
		expect(authIdentityRepository.save).not.toHaveBeenCalled();
		expect(personRepository.createPersonWithProjectAndAuthIdentity).not.toHaveBeenCalled();
		expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
	};

	beforeEach(() => {
		vi.resetAllMocks();

		globalConfig = mock<GlobalConfig>({
			sso: {
				oidc: {
					graphLazySeedEnabled: true,
					graphLazySeedProvisionUser: true,
					graphLazySeedNegativeCacheTtlMs: 60_000,
				},
			},
		});
		graphTokenExchanger = mock<GraphTokenExchanger>();
		oauthService = mock<OauthService>();
		credentialsRepository = mock<CredentialsRepository>();
		authIdentityRepository = mock<AuthIdentityRepository>();
		personRepository = mock<PersonRepository>();
		eventService = mock<EventService>();
		oidcService = mock<OidcService>();

		oidcService.getLazySeedRuntimeConfig.mockReturnValue({
			clientId: CLIENT_ID,
			clientSecret: 'client-secret',
		});
		oidcService.getLazySeedExpectedIssuer.mockResolvedValue(ISSUER);
		oidcService.getLazySeedTokenEndpoint.mockResolvedValue('https://login.example.com/token');
		oidcService.getOptedInResolverIds.mockResolvedValue(new Set([RESOLVER_ID]));
		oidcService.assertClaimsAllowedToSignIn.mockResolvedValue(undefined);
		oidcService.isEmailVerifiedForLinking.mockReturnValue(true);
		oidcService.isLoginEnabled.mockReturnValue(true);
		oidcService.checkGraphSeedCompatibility.mockResolvedValue({ compatible: true });

		linkedTo(person('existing-user-id'));
		credentialsRepository.findResolvableByIds.mockResolvedValue([
			{
				id: CREDENTIAL_ID,
				name: 'Microsoft Outlook account',
				type: CREDENTIAL_TYPE,
				data: 'encrypted-data',
				isResolvable: true,
				resolverId: null,
			} as CredentialsEntity,
		]);
		graphTokenExchanger.exchange.mockResolvedValue(graphTokens);
		oauthService.saveDynamicCredential.mockResolvedValue(undefined);

		service = new OidcWebhookSeederService(
			globalConfig,
			graphTokenExchanger,
			oauthService,
			credentialsRepository,
			authIdentityRepository,
			personRepository,
			eventService,
			logger,
			oidcService,
		);
	});

	describe('gates', () => {
		it('skips with lazy_seed_disabled when the flag is off', async () => {
			globalConfig.sso.oidc.graphLazySeedEnabled = false;

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_disabled',
			});
			expectNoSeed();
			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-lazy-seed-skipped', {
				credentialId: CREDENTIAL_ID,
				resolverId: RESOLVER_ID,
				reason: 'lazy_seed_disabled',
			});
		});

		it('reports enablement and candidacy from config and the bearer', () => {
			expect(service.isEnabled()).toBe(true);
			expect(service.isCandidate(buildRequest())).toBe(true);
			expect(service.isCandidate(buildRequest(''))).toBe(false);
			expect(service.isCandidate(buildRequest(undefined, ''))).toBe(false);
		});

		it('skips opaque bearers as an audience mismatch', async () => {
			await expect(service.tryLazySeed(buildRequest('opaque-token-blob'))).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_token_audience_mismatch',
			});
			expectNoSeed();
		});

		it('skips a JWT without a subject', async () => {
			const bearer = encodeJwt({ ...validClaims, sub: undefined });

			await expect(service.tryLazySeed(buildRequest(bearer))).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_token_audience_mismatch',
			});
		});

		it('uses `oid` as the subject when `sub` is absent', async () => {
			const bearer = encodeJwt({ ...validClaims, sub: undefined, oid: 'object-id' });

			await service.tryLazySeed(buildRequest(bearer));

			expect(authIdentityRepository.findByProviderIdWithUser).toHaveBeenCalledWith(
				'object-id',
				'oidc',
			);
		});

		it('skips a bearer issued for another audience', async () => {
			const bearer = encodeJwt({ ...validClaims, aud: 'some-other-app' });

			await expect(service.tryLazySeed(buildRequest(bearer))).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_token_audience_mismatch',
			});
			expect(eventService.emit).toHaveBeenCalledWith(
				'oidc-graph-token-lazy-seed-skipped',
				expect.objectContaining({ reason: 'lazy_seed_token_audience_mismatch', subject: SUBJECT }),
			);
		});

		it.each([`api://${CLIENT_ID}`, ['other-app', CLIENT_ID]])(
			'accepts the n8n app audience %j',
			async (aud) => {
				const bearer = encodeJwt({ ...validClaims, aud });

				await expect(service.tryLazySeed(buildRequest(bearer))).resolves.toEqual({ seeded: true });
			},
		);

		it('skips a bearer from another issuer', async () => {
			oidcService.getLazySeedExpectedIssuer.mockResolvedValue('https://other-tenant.example/');

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_token_issuer_mismatch',
			});
			expectNoSeed();
		});

		it('skips when the expected issuer cannot be discovered', async () => {
			oidcService.getLazySeedExpectedIssuer.mockResolvedValue(undefined);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_token_issuer_mismatch',
			});
		});

		it('skips a resolver that did not opt in', async () => {
			oidcService.getOptedInResolverIds.mockResolvedValue(new Set(['some-other-resolver']));

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_resolver_not_opted_in',
			});
			expectNoSeed();
		});
	});

	describe('user resolution', () => {
		it('seeds for the person linked to the subject', async () => {
			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({ seeded: true });

			expect(authIdentityRepository.findByProviderIdWithUser).toHaveBeenCalledWith(SUBJECT, 'oidc');
			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-lazy-seeded', {
				userId: 'existing-user-id',
				subject: SUBJECT,
				resolverId: RESOLVER_ID,
				credentialId: CREDENTIAL_ID,
				credentialType: CREDENTIAL_TYPE,
				userProvisioned: false,
			});
		});

		it('applies the role-mapping login gate before resolving the user', async () => {
			oidcService.assertClaimsAllowedToSignIn.mockRejectedValue(
				new ForbiddenError('Access denied by SSO role mapping configuration'),
			);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_obo_failed',
			});
			expect(oidcService.assertClaimsAllowedToSignIn).toHaveBeenCalledWith(
				expect.objectContaining({ sub: SUBJECT }),
			);
			expect(authIdentityRepository.findByProviderIdWithUser).not.toHaveBeenCalled();
			expect(personRepository.createPersonWithProjectAndAuthIdentity).not.toHaveBeenCalled();
			expectNoSeed();
		});

		it('does not seed for a subject linked to a service account', async () => {
			linkedTo(new ServiceAccount());

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_user_not_provisioned',
			});
			expect(personRepository.findByEmailWithAuthIdentities).not.toHaveBeenCalled();
			expectNoAccountChange();
		});

		it('skips an unknown subject when provisioning is disabled', async () => {
			globalConfig.sso.oidc.graphLazySeedProvisionUser = false;
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_user_not_provisioned',
			});
			expect(personRepository.findByEmailWithAuthIdentities).not.toHaveBeenCalled();
			expectNoAccountChange();
		});

		it('skips an unknown subject whose bearer has no usable email', async () => {
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			const bearer = encodeJwt({ ...validClaims, email: 'not-an-email' });

			await expect(service.tryLazySeed(buildRequest(bearer))).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_user_not_provisioned',
			});
			expect(personRepository.createPersonWithProjectAndAuthIdentity).not.toHaveBeenCalled();
		});

		it('links the subject to an existing person with the same verified email', async () => {
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(person('user-by-email-id'));
			const identity = { providerId: SUBJECT } as AuthIdentity;
			authIdentityRepository.create.mockReturnValue(identity as never);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({ seeded: true });

			expect(personRepository.findByEmailWithAuthIdentities).toHaveBeenCalledWith(
				'user@example.com',
			);
			expect(authIdentityRepository.create).toHaveBeenCalledWith({
				providerId: SUBJECT,
				providerType: 'oidc',
				userId: 'user-by-email-id',
			});
			expect(authIdentityRepository.save).toHaveBeenCalledWith(identity);
			expect(eventService.emit).toHaveBeenCalledWith(
				'oidc-graph-token-lazy-seeded',
				expect.objectContaining({ userId: 'user-by-email-id', userProvisioned: false }),
			);
		});

		it('does not link an existing person when the email is not verified', async () => {
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(person('user-by-email-id'));
			oidcService.isEmailVerifiedForLinking.mockReturnValue(false);
			const bearer = encodeJwt({ ...validClaims, email_verified: false });

			await expect(service.tryLazySeed(buildRequest(bearer))).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_user_not_provisioned',
			});
			expect(oidcService.isEmailVerifiedForLinking).toHaveBeenCalledWith(false);
			expectNoAccountChange();
		});

		it('does not link an existing person on the preferred_username claim', async () => {
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(person('user-by-email-id'));
			const bearer = encodeJwt({
				...validClaims,
				email: undefined,
				preferred_username: 'User@Example.com',
			});

			await expect(service.tryLazySeed(buildRequest(bearer))).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_user_not_provisioned',
			});
			expect(personRepository.findByEmailWithAuthIdentities).toHaveBeenCalledWith(
				'user@example.com',
			);
			expectNoAccountChange();
		});

		it('provisions from the preferred_username claim when no person has that email', async () => {
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(null);
			personRepository.createPersonWithProjectAndAuthIdentity.mockResolvedValue(
				person('jit-user-id'),
			);
			const bearer = encodeJwt({
				...validClaims,
				email: undefined,
				preferred_username: 'User@Example.com',
			});

			await expect(service.tryLazySeed(buildRequest(bearer))).resolves.toEqual({ seeded: true });
			expect(personRepository.createPersonWithProjectAndAuthIdentity).toHaveBeenCalledWith(
				expect.objectContaining({ email: 'user@example.com' }),
				{ providerId: SUBJECT, providerType: 'oidc' },
			);
		});

		it('does not link or provision a user when OIDC login is not enabled', async () => {
			oidcService.isLoginEnabled.mockReturnValue(false);
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(person('user-by-email-id'));

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_user_not_provisioned',
			});
			expect(personRepository.findByEmailWithAuthIdentities).not.toHaveBeenCalled();
			expectNoAccountChange();
		});

		it('still seeds an already linked person when OIDC login is not enabled', async () => {
			oidcService.isLoginEnabled.mockReturnValue(false);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({ seeded: true });
		});

		it('provisions a person with an identity for an unknown subject', async () => {
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(null);
			personRepository.createPersonWithProjectAndAuthIdentity.mockResolvedValue(
				person('jit-user-id'),
			);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({ seeded: true });

			expect(personRepository.createPersonWithProjectAndAuthIdentity).toHaveBeenCalledWith(
				expect.objectContaining({
					firstName: 'Test',
					lastName: 'User',
					email: 'user@example.com',
					authIdentities: [],
				}),
				{ providerId: SUBJECT, providerType: 'oidc' },
			);
			expect(eventService.emit).toHaveBeenCalledWith(
				'oidc-graph-token-lazy-seeded',
				expect.objectContaining({ userId: 'jit-user-id', userProvisioned: true }),
			);
		});

		it('reports a failure when provisioning throws', async () => {
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(null);
			personRepository.createPersonWithProjectAndAuthIdentity.mockRejectedValue(
				new Error('transaction failed'),
			);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_obo_failed',
			});
			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-lazy-seed-failed', {
				subject: SUBJECT,
				resolverId: RESOLVER_ID,
				credentialId: CREDENTIAL_ID,
				errorMessage: 'transaction failed',
			});
		});
	});

	describe('exchange and storage', () => {
		it('stores the Graph tokens with the inbound bearer as the resolver identity', async () => {
			const bearer = encodeJwt(validClaims);

			await service.tryLazySeed(buildRequest(bearer));

			expect(graphTokenExchanger.exchange).toHaveBeenCalledWith({
				subject: SUBJECT,
				clientId: CLIENT_ID,
				clientSecret: 'client-secret',
				userAccessToken: bearer,
				resolveTokenEndpoint: expect.any(Function),
			});
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledWith(
				expect.objectContaining({ id: CREDENTIAL_ID }),
				{
					oauthTokenData: {
						access_token: 'graph-access-token',
						refresh_token: 'graph-refresh-token',
						token_type: 'Bearer',
						expires_in: 3599,
					},
				},
				bearer,
				RESOLVER_ID,
				{
					source: 'oidc-webhook-lazy-seed',
					enrolledAt: expect.any(Number),
					userId: 'existing-user-id',
					subject: SUBJECT,
				},
			);
		});

		it('resolves the token endpoint through OIDC discovery', async () => {
			await service.tryLazySeed(buildRequest());

			const [{ resolveTokenEndpoint }] = graphTokenExchanger.exchange.mock.calls[0];
			await expect(resolveTokenEndpoint()).resolves.toBe('https://login.example.com/token');
		});

		it('omits refresh_token when the OBO response has none', async () => {
			graphTokenExchanger.exchange.mockResolvedValue({ ...graphTokens, refresh_token: undefined });

			await service.tryLazySeed(buildRequest());

			const [, data] = oauthService.saveDynamicCredential.mock.calls[0];
			expect(data).toEqual({
				oauthTokenData: {
					access_token: 'graph-access-token',
					token_type: 'Bearer',
					expires_in: 3599,
				},
			});
		});

		it('reports a failure when the credential is no longer resolvable', async () => {
			credentialsRepository.findResolvableByIds.mockResolvedValue([]);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_obo_failed',
			});
			expect(credentialsRepository.findResolvableByIds).toHaveBeenCalledWith([CREDENTIAL_ID]);
			expectNoSeed();
		});

		it('skips incompatible or mismatched-client credentials before exchanging tokens', async () => {
			oidcService.checkGraphSeedCompatibility.mockResolvedValueOnce({
				compatible: false,
				reason: 'client_id_mismatch',
			});

			const result = await service.tryLazySeed(buildRequest());

			expect(result).toEqual({ seeded: false, reason: 'lazy_seed_obo_failed' });
			expect(graphTokenExchanger.exchange).not.toHaveBeenCalled();
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
		});

		it('isolates singleflight and negative cache per resolverId for shared credentials', async () => {
			oidcService.getOptedInResolverIds.mockResolvedValue(new Set(['resolver-a', 'resolver-b']));

			const [resA, resB] = await Promise.all([
				service.tryLazySeed({ ...buildRequest(), resolverId: 'resolver-a' }),
				service.tryLazySeed({ ...buildRequest(), resolverId: 'resolver-b' }),
			]);

			expect(resA).toEqual({ seeded: true });
			expect(resB).toEqual({ seeded: true });
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(2);
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				expect.any(String),
				'resolver-a',
				expect.anything(),
			);
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledWith(
				expect.anything(),
				expect.anything(),
				expect.any(String),
				'resolver-b',
				expect.anything(),
			);
		});

		it('reports a failure when the exchange returns no tokens', async () => {
			graphTokenExchanger.exchange.mockResolvedValue(null);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_obo_failed',
			});
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-lazy-seed-failed', {
				subject: SUBJECT,
				resolverId: RESOLVER_ID,
				credentialId: CREDENTIAL_ID,
				errorMessage: 'OBO exchange returned no tokens',
			});
		});

		it('runs the token exchange before it resolves the user', async () => {
			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({ seeded: true });

			const [exchangeOrder] = graphTokenExchanger.exchange.mock.invocationCallOrder;
			const [lookupOrder] =
				authIdentityRepository.findByProviderIdWithUser.mock.invocationCallOrder;
			expect(exchangeOrder).toBeLessThan(lookupOrder);
		});

		it.each([
			['returns no tokens', () => graphTokenExchanger.exchange.mockResolvedValue(null)],
			[
				'throws',
				() => graphTokenExchanger.exchange.mockRejectedValue(new Error('OBO exchange failed')),
			],
		])('does not resolve, link or provision a user when the exchange %s', async (_, arrange) => {
			arrange();
			authIdentityRepository.findByProviderIdWithUser.mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities.mockResolvedValue(null);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_obo_failed',
			});
			expect(authIdentityRepository.findByProviderIdWithUser).not.toHaveBeenCalled();
			expect(personRepository.findByEmailWithAuthIdentities).not.toHaveBeenCalled();
			expectNoAccountChange();
		});

		it('reports the full cause chain when storing fails', async () => {
			oauthService.saveDynamicCredential.mockRejectedValue(
				new Error('Failed to store dynamic credentials data', {
					cause: new Error('UserInfo query failed'),
				}),
			);

			await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({
				seeded: false,
				reason: 'lazy_seed_obo_failed',
			});
			expect(eventService.emit).toHaveBeenCalledWith(
				'oidc-graph-token-lazy-seed-failed',
				expect.objectContaining({
					errorMessage: 'Failed to store dynamic credentials data → UserInfo query failed',
				}),
			);
		});
	});

	describe('concurrency and negative cache', () => {
		it('coalesces concurrent attempts for the same subject and credential', async () => {
			let releaseExchange: (value: typeof graphTokens) => void = () => {};
			graphTokenExchanger.exchange.mockReturnValue(
				new Promise((resolve) => {
					releaseExchange = resolve;
				}),
			);

			const first = service.tryLazySeed(buildRequest());
			const second = service.tryLazySeed(buildRequest());
			await vi.waitFor(() => expect(graphTokenExchanger.exchange).toHaveBeenCalled());
			releaseExchange(graphTokens);

			await expect(Promise.all([first, second])).resolves.toEqual([
				{ seeded: true },
				{ seeded: true },
			]);
			expect(graphTokenExchanger.exchange).toHaveBeenCalledTimes(1);
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
		});

		it('short-circuits repeat attempts after a failure until the cache expires', async () => {
			vi.useFakeTimers();
			try {
				graphTokenExchanger.exchange.mockResolvedValue(null);

				await expect(service.tryLazySeed(buildRequest())).resolves.toMatchObject({
					reason: 'lazy_seed_obo_failed',
				});
				await expect(service.tryLazySeed(buildRequest())).resolves.toMatchObject({
					reason: 'lazy_seed_negative_cache_hit',
				});
				expect(graphTokenExchanger.exchange).toHaveBeenCalledTimes(1);

				vi.advanceTimersByTime(60_001);
				graphTokenExchanger.exchange.mockResolvedValue(graphTokens);

				await expect(service.tryLazySeed(buildRequest())).resolves.toEqual({ seeded: true });
				expect(graphTokenExchanger.exchange).toHaveBeenCalledTimes(2);
			} finally {
				vi.useRealTimers();
			}
		});

		it('keys the negative cache per credential', async () => {
			graphTokenExchanger.exchange.mockResolvedValueOnce(null);
			await service.tryLazySeed(buildRequest());

			const otherCredential = buildRequest();
			otherCredential.credentialsResolveMetadata = {
				...otherCredential.credentialsResolveMetadata,
				id: 'other-cred',
			};
			credentialsRepository.findResolvableByIds.mockResolvedValue([
				{ id: 'other-cred', type: CREDENTIAL_TYPE } as CredentialsEntity,
			]);

			await expect(service.tryLazySeed(otherCredential)).resolves.toEqual({ seeded: true });
		});

		it('drops the oldest entry when the negative cache is full', async () => {
			graphTokenExchanger.exchange.mockResolvedValue(null);
			const requestFor = (subject: string) =>
				buildRequest(encodeJwt({ ...validClaims, sub: subject }));

			for (let i = 0; i <= 10_000; i++) {
				await service.tryLazySeed(requestFor(`subject-${i}`));
			}

			await expect(service.tryLazySeed(requestFor('subject-10000'))).resolves.toMatchObject({
				reason: 'lazy_seed_negative_cache_hit',
			});
			await expect(service.tryLazySeed(requestFor('subject-1'))).resolves.toMatchObject({
				reason: 'lazy_seed_negative_cache_hit',
			});
			await expect(service.tryLazySeed(requestFor('subject-0'))).resolves.toMatchObject({
				reason: 'lazy_seed_obo_failed',
			});
		});
	});
});
