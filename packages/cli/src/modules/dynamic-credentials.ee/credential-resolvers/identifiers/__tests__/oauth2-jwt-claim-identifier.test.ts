import type { HttpRequestClient, OutboundHttp } from '@n8n/backend-network';
import { mockLogger } from '@n8n/backend-test-utils';
import { Time } from '@n8n/constants';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type { JSONWebKeySet, JWK, KeyObject } from 'jose';
import type { IHttpRequestOptions } from 'n8n-workflow';
import { mock } from 'vitest-mock-extended';

import type { CacheService } from '@n8n/backend-services';

import { IdentifierValidationError } from '../identifier-interface';
import { OAuth2JwtClaimIdentifier } from '../oauth2-jwt-claim-identifier';
import { OAuth2MetadataHttpClient } from '../oauth2-metadata-http-client';
import { AUDIENCE_MISMATCH_MESSAGE } from '../oauth2-utils';

const ISSUER = 'https://login.example.com/tenant/v2.0';
const METADATA_URI = 'https://login.example.com/tenant/v2.0/.well-known/openid-configuration';
const JWKS_URI = 'https://login.example.com/tenant/discovery/v2.0/keys';
const AUDIENCE = 'api://n8n-app';

const validMetadata = { issuer: ISSUER, jwks_uri: JWKS_URI };

type KeyContext = { privateKey: KeyObject; publicJwk: JWK };

async function createKeyContext(kid = 'test-kid-1'): Promise<KeyContext> {
	const { privateKey, publicKey } = await generateKeyPair('RS256');
	const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
	return { privateKey, publicJwk };
}

async function signToken(
	keyCtx: KeyContext,
	overrides: {
		audience?: string;
		issuer?: string;
		sub?: string;
		oid?: string;
		expSecondsFromNow?: number;
	} = {},
): Promise<string> {
	const nowSeconds = Math.floor(Date.now() / 1000);
	return await new SignJWT({
		sub: overrides.sub ?? 'subject-from-jwt',
		...(overrides.oid !== undefined ? { oid: overrides.oid } : {}),
	})
		.setProtectedHeader({ alg: 'RS256', kid: keyCtx.publicJwk.kid })
		.setIssuer(overrides.issuer ?? ISSUER)
		.setAudience(overrides.audience ?? AUDIENCE)
		.setIssuedAt(nowSeconds)
		.setExpirationTime(nowSeconds + (overrides.expSecondsFromNow ?? 3600))
		.sign(keyCtx.privateKey);
}

describe('OAuth2JwtClaimIdentifier', () => {
	const logger = mockLogger();
	const cache = mock<CacheService>();
	const request = vi.fn();
	const outboundHttp = mock<OutboundHttp>();
	let identifier: OAuth2JwtClaimIdentifier;
	let keyCtx: KeyContext;

	const baseOptions = {
		metadataUri: METADATA_URI,
		subjectClaim: 'sub',
		validation: 'oauth2-jwt-claim' as const,
	};
	const validOptions = { ...baseOptions, expectedAudience: AUDIENCE };

	const stubEndpoints = (keySet: unknown = { keys: [keyCtx.publicJwk] }) => {
		request.mockImplementation(async (options: IHttpRequestOptions) => {
			if (options.url === METADATA_URI) return { statusCode: 200, body: validMetadata };
			if (options.url === JWKS_URI) return { statusCode: 200, body: keySet };
			throw new Error(`Unexpected request to ${String(options.url)}`);
		});
	};

	const subjectCacheCall = () => cache.set.mock.calls.find((call) => call[0].includes(':subject:'));

	beforeAll(async () => {
		keyCtx = await createKeyContext();
	});

	beforeEach(() => {
		vi.clearAllMocks();
		outboundHttp.requests.mockReturnValue(mock<HttpRequestClient>({ request }));
		identifier = new OAuth2JwtClaimIdentifier(
			logger,
			cache,
			new OAuth2MetadataHttpClient(logger, cache, outboundHttp),
		);
		cache.get.mockResolvedValue(undefined);
		cache.set.mockResolvedValue();
	});

	describe('Happy Path', () => {
		test('should resolve subject from a verified JWT', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { sub: 'subject-1' });

			const result = await identifier.resolve({ identity: token, version: 1 }, validOptions);

			expect(result).toBe('subject-1');
			expect(cache.set).toHaveBeenCalledWith(
				expect.stringContaining('oauth2-jwt-claim-identifier:subject'),
				'subject-1',
				expect.any(Number),
			);
		});

		test('should fetch metadata and JWKS through the guarded client', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx);

			await identifier.resolve({ identity: token, version: 1 }, validOptions);

			expect(request).toHaveBeenCalledWith(
				expect.objectContaining({
					url: METADATA_URI,
					method: 'GET',
					returnFullResponse: true,
					ignoreHttpStatusErrors: true,
				}),
			);
			expect(request).toHaveBeenCalledWith(expect.objectContaining({ url: JWKS_URI }));
		});

		test('should return cached subject on subsequent calls', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx);
			cache.get.mockResolvedValueOnce(undefined).mockResolvedValueOnce('cached-subject');

			const result = await identifier.resolve({ identity: token, version: 1 }, validOptions);

			expect(result).toBe('cached-subject');
			expect(request).toHaveBeenCalledTimes(1);
		});

		test('should support a custom subject claim (e.g. oid)', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { sub: 'opaque-sub', oid: 'object-id-123' });

			const result = await identifier.resolve(
				{ identity: token, version: 1 },
				{ ...validOptions, subjectClaim: 'oid' },
			);

			expect(result).toBe('object-id-123');
		});

		test('should accept the legacy `audience` option from stored resolver configs', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { sub: 'legacy-subject' });

			const result = await identifier.resolve(
				{ identity: token, version: 1 },
				{ ...baseOptions, audience: AUDIENCE },
			);

			expect(result).toBe('legacy-subject');
		});

		test('should prefer `expectedAudience` over the legacy `audience` option', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx);

			await expect(
				identifier.resolve(
					{ identity: token, version: 1 },
					{ ...validOptions, audience: 'some-other-audience' },
				),
			).resolves.toBe('subject-from-jwt');
		});

		test('should key the subject cache on the audience and subject claim', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { oid: 'object-id-123' });

			await identifier.resolve({ identity: token, version: 1 }, validOptions);
			await identifier.resolve(
				{ identity: token, version: 1 },
				{ ...validOptions, subjectClaim: 'oid' },
			);

			const subjectKeys = cache.set.mock.calls
				.map((call) => call[0])
				.filter((key) => key.includes(':subject:'));
			expect(new Set(subjectKeys).size).toBe(2);
		});
	});

	describe('Validation', () => {
		test('validateOptions succeeds when metadata has jwks_uri', async () => {
			stubEndpoints();
			await expect(identifier.validateOptions(validOptions)).resolves.toBeUndefined();
		});

		test('validateOptions rejects when no audience is configured', async () => {
			await expect(identifier.validateOptions(baseOptions)).rejects.toThrow(
				IdentifierValidationError,
			);
		});

		test('validateOptions rejects a blank audience', async () => {
			await expect(
				identifier.validateOptions({ ...validOptions, expectedAudience: '   ' }),
			).rejects.toThrow(IdentifierValidationError);
			await expect(
				identifier.validateOptions({ ...validOptions, expectedAudience: '', audience: ' ' }),
			).rejects.toThrow(IdentifierValidationError);
		});

		test('validateOptions rejects when the metadata document lacks jwks_uri', async () => {
			request.mockResolvedValue({ statusCode: 200, body: { issuer: ISSUER } });
			await expect(identifier.validateOptions(validOptions)).rejects.toThrow(
				'Invalid OAuth2 metadata format',
			);
		});

		test('validateOptions rejects when the metadata URL is unreachable', async () => {
			request.mockRejectedValue(new Error('ECONNREFUSED'));
			const error = await identifier.validateOptions(validOptions).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(IdentifierValidationError);
			expect((error as Error).message).toContain('Could not reach metadata URL');
		});
	});

	describe('Critical Errors', () => {
		test('rejects an expired token', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { expSecondsFromNow: -10 });

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow(/token_expired/);
		});

		test('rejects a token issued for a different audience', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { audience: 'some-other-app-id' });

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow(AUDIENCE_MISMATCH_MESSAGE);
		});

		test('rejects a token whose issuer does not match the discovered issuer', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { issuer: 'https://other.example/v2.0' });

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow(/claim_mismatch:iss/);
		});

		test('rejects a token whose signature does not match the published key', async () => {
			stubEndpoints();
			const otherKey = await createKeyContext(keyCtx.publicJwk.kid);
			const token = await signToken(otherKey);

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow(/bad_signature/);
		});

		test('rejects a malformed JWT', async () => {
			stubEndpoints();
			await expect(
				identifier.resolve({ identity: 'not-a-jwt-at-all', version: 1 }, validOptions),
			).rejects.toThrow(/malformed_jwt/);
		});

		test('rejects a verified JWT that is missing the configured subject claim', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx);

			await expect(
				identifier.resolve(
					{ identity: token, version: 1 },
					{ ...validOptions, subjectClaim: 'oid' },
				),
			).rejects.toThrow(/JWT missing subject claim/);
		});

		test('rejects when the JWKS endpoint returns a non-200', async () => {
			request.mockImplementation(async (options: IHttpRequestOptions) =>
				options.url === METADATA_URI
					? { statusCode: 200, body: validMetadata }
					: { statusCode: 503, body: 'service unavailable' },
			);
			const token = await signToken(keyCtx);

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow('status code: 503');
		});

		test('rejects when the JWKS document is malformed', async () => {
			stubEndpoints({ not_keys: 'wrong' });
			const token = await signToken(keyCtx);

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow(IdentifierValidationError);
		});
	});

	describe('Key rotation', () => {
		test('refetches the key set once when the token carries an unknown kid', async () => {
			const rotatedKey = await createKeyContext('rotated-kid');
			const staleJwks: JSONWebKeySet = { keys: [keyCtx.publicJwk] };
			let jwksFetches = 0;
			request.mockImplementation(async (options: IHttpRequestOptions) => {
				if (options.url === METADATA_URI) return { statusCode: 200, body: validMetadata };
				jwksFetches++;
				return {
					statusCode: 200,
					body: jwksFetches === 1 ? staleJwks : { keys: [rotatedKey.publicJwk] },
				};
			});
			const token = await signToken(rotatedKey, { sub: 'rotated-subject' });

			const result = await identifier.resolve({ identity: token, version: 1 }, validOptions);

			expect(result).toBe('rotated-subject');
			expect(jwksFetches).toBe(2);
		});

		test('rejects with unknown_kid when the refreshed key set still lacks the kid', async () => {
			stubEndpoints();
			const otherKey = await createKeyContext('rotated-kid');
			const token = await signToken(otherKey);

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow(/unknown_kid/);
		});

		test('does not refetch while the refresh cooldown is held', async () => {
			stubEndpoints();
			cache.get.mockImplementation(async (key: string) =>
				key.includes(':jwks-refresh:') ? true : undefined,
			);
			const otherKey = await createKeyContext('rotated-kid');
			const token = await signToken(otherKey);

			await expect(
				identifier.resolve({ identity: token, version: 1 }, validOptions),
			).rejects.toThrow(/unknown_kid/);
			const jwksRequests = request.mock.calls.filter(([options]) => options?.url === JWKS_URI);
			expect(jwksRequests).toHaveLength(1);
		});
	});

	describe('TTL Handling', () => {
		test('caps TTL for long-lived tokens', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { expSecondsFromNow: 7200 });

			await identifier.resolve({ identity: token, version: 1 }, validOptions);

			expect(subjectCacheCall()?.[2]).toBe(5 * Time.minutes.toMilliseconds);
		});

		test('never caches a subject past the token expiry', async () => {
			stubEndpoints();
			const token = await signToken(keyCtx, { expSecondsFromNow: 5 });

			await identifier.resolve({ identity: token, version: 1 }, validOptions);

			const ttl = subjectCacheCall()?.[2];
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(5 * Time.seconds.toMilliseconds);
		});
	});
});
