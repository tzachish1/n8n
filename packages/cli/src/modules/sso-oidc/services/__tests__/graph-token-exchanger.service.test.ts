import type { HttpRequestClient, OutboundHttp } from '@n8n/backend-network';
import type { EventService } from '@n8n/backend-services';
import { mockLogger } from '@n8n/backend-test-utils';
import type { GlobalConfig } from '@n8n/config';
import type { IHttpRequestOptions } from 'n8n-workflow';
import { mock } from 'vitest-mock-extended';

import { GraphTokenExchanger } from '../graph-token-exchanger.service';

const TOKEN_ENDPOINT = 'https://login.example.com/tenant-id/oauth2/v2.0/token';

describe('GraphTokenExchanger', () => {
	const logger = mockLogger();
	const eventService = mock<EventService>();
	const outboundHttp = mock<OutboundHttp>();
	const request = vi.fn();
	let globalConfig: GlobalConfig;
	let exchanger: GraphTokenExchanger;

	const baseRequest = () => ({
		userId: 'user-id',
		clientId: 'test-client-id',
		clientSecret: 'test-client-secret',
		userAccessToken: 'user-api-access-token',
		resolveTokenEndpoint: vi.fn().mockResolvedValue(TOKEN_ENDPOINT),
	});

	const respond = (statusCode: number, body: unknown) =>
		request.mockResolvedValue({ statusCode, body, headers: {} });

	const respondWithTokens = (overrides: Record<string, unknown> = {}) =>
		respond(200, {
			access_token: 'graph-access-token',
			refresh_token: 'graph-refresh-token',
			expires_in: 3599,
			token_type: 'Bearer',
			...overrides,
		});

	const sentBody = () => {
		const [options] = request.mock.calls[0] as [IHttpRequestOptions];
		return options.body as URLSearchParams;
	};

	const expectSkipped = () =>
		expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-skipped', {
			userId: 'user-id',
			reason: 'obo_exchange_failed',
		});

	beforeEach(() => {
		vi.clearAllMocks();
		request.mockReset();
		outboundHttp.requests.mockReturnValue(mock<HttpRequestClient>({ request }));
		globalConfig = mock<GlobalConfig>({
			sso: {
				oidc: {
					graphScopes: 'https://graph.microsoft.com/Mail.ReadWrite',
					graphSeedFailOpen: true,
				},
			},
		});
		exchanger = new GraphTokenExchanger(globalConfig, eventService, logger, outboundHttp);
	});

	it('builds its client with the login flow SSRF policy and a timeout', () => {
		expect(outboundHttp.requests).toHaveBeenCalledWith({
			useDefaultSsrfPolicy: 'unsafe',
			timeout: expect.any(Number),
		});
	});

	describe('happy path', () => {
		it('posts the OBO request and returns the parsed response', async () => {
			respondWithTokens();

			const result = await exchanger.exchange(baseRequest());

			expect(result).toEqual({
				access_token: 'graph-access-token',
				refresh_token: 'graph-refresh-token',
				expires_in: 3599,
			});
			expect(request).toHaveBeenCalledWith(
				expect.objectContaining({
					url: TOKEN_ENDPOINT,
					method: 'POST',
					headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
					returnFullResponse: true,
					ignoreHttpStatusErrors: true,
				}),
			);

			const body = sentBody();
			expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
			expect(body.get('requested_token_use')).toBe('on_behalf_of');
			expect(body.get('client_id')).toBe('test-client-id');
			expect(body.get('client_secret')).toBe('test-client-secret');
			expect(body.get('assertion')).toBe('user-api-access-token');
			expect(body.get('scope')).toBe('https://graph.microsoft.com/Mail.ReadWrite offline_access');
			expect(eventService.emit).not.toHaveBeenCalled();
		});

		it('defaults the scope to /.default when graphScopes is blank', async () => {
			globalConfig.sso.oidc.graphScopes = '   ';
			respondWithTokens();

			await exchanger.exchange(baseRequest());

			expect(sentBody().get('scope')).toBe('https://graph.microsoft.com/.default offline_access');
		});

		it('returns refresh_token as undefined when the response omits it', async () => {
			respondWithTokens({ refresh_token: undefined });

			const result = await exchanger.exchange(baseRequest());

			expect(result).toEqual({
				access_token: 'graph-access-token',
				refresh_token: undefined,
				expires_in: 3599,
			});
			expect(eventService.emit).not.toHaveBeenCalled();
		});
	});

	describe('token endpoint resolution failures', () => {
		it('returns null when resolveTokenEndpoint throws (fail-open)', async () => {
			const req = baseRequest();
			req.resolveTokenEndpoint.mockRejectedValue(new Error('discovery boom'));

			await expect(exchanger.exchange(req)).resolves.toBeNull();

			expect(request).not.toHaveBeenCalled();
			expectSkipped();
		});

		it('rethrows the original error when failing closed', async () => {
			globalConfig.sso.oidc.graphSeedFailOpen = false;
			const req = baseRequest();
			const discoveryError = new Error('discovery boom');
			req.resolveTokenEndpoint.mockRejectedValue(discoveryError);

			await expect(exchanger.exchange(req)).rejects.toBe(discoveryError);
			expectSkipped();
		});

		it('returns null when no token endpoint is discovered (fail-open)', async () => {
			const req = baseRequest();
			req.resolveTokenEndpoint.mockResolvedValue(undefined);

			await expect(exchanger.exchange(req)).resolves.toBeNull();

			expect(request).not.toHaveBeenCalled();
			expectSkipped();
		});

		it('throws when no token endpoint is discovered and failing closed', async () => {
			globalConfig.sso.oidc.graphSeedFailOpen = false;
			const req = baseRequest();
			req.resolveTokenEndpoint.mockResolvedValue(undefined);

			await expect(exchanger.exchange(req)).rejects.toThrow(
				/IdP discovery is missing token_endpoint/,
			);
		});
	});

	describe('OBO call failures', () => {
		it('returns null on a network error (fail-open)', async () => {
			request.mockRejectedValue(new Error('ECONNRESET'));

			await expect(exchanger.exchange(baseRequest())).resolves.toBeNull();
			expectSkipped();
		});

		it('rethrows the network error when failing closed', async () => {
			globalConfig.sso.oidc.graphSeedFailOpen = false;
			const networkError = new Error('ECONNRESET');
			request.mockRejectedValue(networkError);

			await expect(exchanger.exchange(baseRequest())).rejects.toBe(networkError);
		});

		it('logs the IdP error description on rejection without logging tokens', async () => {
			respond(400, {
				error: 'invalid_grant',
				error_description: 'AADSTS50013: Assertion failed signature validation.',
			});

			await expect(exchanger.exchange(baseRequest())).resolves.toBeNull();

			expectSkipped();
			expect(logger.error).toHaveBeenCalledWith('OIDC Graph OBO: IdP rejected exchange', {
				userId: 'user-id',
				status: 400,
				idpError: 'invalid_grant',
				idpErrorDescription: 'AADSTS50013: Assertion failed signature validation.',
			});
			expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(
				'user-api-access-token',
			);
		});

		it('throws on IdP rejection when failing closed', async () => {
			globalConfig.sso.oidc.graphSeedFailOpen = false;
			respond(401, { error: 'invalid_client' });

			await expect(exchanger.exchange(baseRequest())).rejects.toThrow(
				/OBO exchange failed: invalid_client/,
			);
		});

		it('tolerates a non-JSON error body', async () => {
			respond(502, 'bad gateway');

			await expect(exchanger.exchange(baseRequest())).resolves.toBeNull();
			expectSkipped();
		});

		it('returns null when a 200 response has no access_token (fail-open)', async () => {
			respond(200, { token_type: 'Bearer' });

			await expect(exchanger.exchange(baseRequest())).resolves.toBeNull();
			expectSkipped();
		});

		it('throws when a 200 response has no access_token and failing closed', async () => {
			globalConfig.sso.oidc.graphSeedFailOpen = false;
			respond(200, { token_type: 'Bearer' });

			await expect(exchanger.exchange(baseRequest())).rejects.toThrow(
				/OBO response missing access_token/,
			);
		});

		it('logs the subject and emits no skip event when no user is known yet', async () => {
			respond(400, { error: 'invalid_grant' });
			const { userId: _userId, ...withoutUser } = baseRequest();

			await expect(
				exchanger.exchange({ ...withoutUser, subject: 'subject-1' }),
			).resolves.toBeNull();

			expect(eventService.emit).not.toHaveBeenCalled();
			expect(logger.error).toHaveBeenCalledWith(
				'OIDC Graph OBO: IdP rejected exchange',
				expect.objectContaining({ subject: 'subject-1', status: 400 }),
			);
		});
	});
});
