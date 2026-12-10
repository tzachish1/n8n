import { getBearerTokenProvider } from '@azure/identity';
import { type ClientOAuth2Options } from '@n8n/client-oauth2';
import type { INode } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { N8nOAuth2TokenCredential } from '../credentials/N8nOAuth2TokenCredential';
import { AZURE_AI_FOUNDRY_AUDIENCE, AZURE_OPENAI_INFERENCE_AUDIENCE } from '../types';
import type { AzureEntraCognitiveServicesOAuth2ApiCredential } from '../types';

const { MockClientOAuth2, mockGetToken } = vi.hoisted(() => {
	const mockGetToken = vi.fn();

	class MockCredentialsFlow {
		getToken = mockGetToken;
	}

	class MockClientOAuth2 {
		credentials: MockCredentialsFlow;

		constructor(readonly options: ClientOAuth2Options) {
			this.credentials = new MockCredentialsFlow();
			MockClientOAuth2.init(options);
		}

		static init = vi.fn();
	}

	return { MockClientOAuth2, MockCredentialsFlow, mockGetToken };
});

vi.mock('@n8n/client-oauth2', () => ({
	ClientOAuth2: MockClientOAuth2,
}));

const mockNode: INode = {
	id: '1',
	name: 'Mock node',
	typeVersion: 2,
	type: 'n8n-nodes-base.mock',
	position: [0, 0],
	parameters: {},
};

const TENANT_ID = '8f2a1b3c-4d5e-6f70-8192-a3b4c5d6e7f8';

describe('N8nOAuth2TokenCredential', () => {
	let mockCredential: AzureEntraCognitiveServicesOAuth2ApiCredential;
	let credential: N8nOAuth2TokenCredential;

	beforeEach(() => {
		mockGetToken.mockResolvedValue({
			data: { access_token: 'fresh-test-token', expires_in: '3599' },
		});

		// A realistic credential: the URLs are what the field expressions resolve to for this
		// tenant, so the assertions below check real values rather than empty strings.
		mockCredential = {
			authQueryParameters: '',
			authentication: 'body',
			authUrl: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/authorize`,
			accessTokenUrl: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/token`,
			grantType: 'clientCredentials',
			clientId: 'test-client-id',
			clientSecret: 'secret',
			customScopes: false,
			apiVersion: '2023-05-15',
			endpoint: 'https://test.openai.azure.com',
			resourceName: 'test-resource',
			oauthTokenData: {
				access_token: 'test-token',
				expires_on: 1234567890,
				ext_expires_on: 0,
			},
			scope: '',
			tenantId: TENANT_ID,
		};

		credential = new N8nOAuth2TokenCredential(mockNode, mockCredential);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	describe('getToken', () => {
		it('should return a token when credentials are valid', async () => {
			// Act
			const result = await credential.getToken();

			// Assert
			expect(result?.token).toBe('fresh-test-token');
			expect(MockClientOAuth2.init).toHaveBeenCalledWith(
				expect.objectContaining({
					clientId: mockCredential.clientId,
					clientSecret: mockCredential.clientSecret,
					// The mint must go to the credential's own tenant, not a default host
					accessTokenUri: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/token`,
				}),
			);
		});

		it('requests the cognitiveservices audience by default', async () => {
			await credential.getToken();

			expect(MockClientOAuth2.init).toHaveBeenCalledWith(
				expect.objectContaining({
					additionalBodyProperties: { resource: `${AZURE_OPENAI_INFERENCE_AUDIENCE}/` },
				}),
			);
		});

		it('requests the audience passed to the constructor, when one is given', async () => {
			credential = new N8nOAuth2TokenCredential(
				mockNode,
				mockCredential,
				AZURE_AI_FOUNDRY_AUDIENCE,
			);

			await credential.getToken();

			expect(MockClientOAuth2.init).toHaveBeenCalledWith(
				expect.objectContaining({
					additionalBodyProperties: { resource: `${AZURE_AI_FOUNDRY_AUDIENCE}/` },
				}),
			);
		});

		// The mint posts the client secret to a stored URL, so it has to run inside the egress
		// policy, as the Databricks token provider does.
		// Saved credentials still hold the old `common` default, so the mint has to refuse it
		// rather than let Entra answer with an opaque AADSTS code.
		it('should refuse a multi-tenant alias before contacting Entra', async () => {
			credential = new N8nOAuth2TokenCredential(mockNode, {
				...mockCredential,
				tenantId: 'common',
			});

			await expect(credential.getToken()).rejects.toThrow('Tenant ID cannot be "common"');
			expect(mockGetToken).not.toHaveBeenCalled();
		});

		it('should hand the egress filter to the token client', async () => {
			const egressFilter = vi.fn();
			credential = new N8nOAuth2TokenCredential(
				mockNode,
				mockCredential,
				undefined,
				egressFilter as never,
			);

			await credential.getToken();

			expect(MockClientOAuth2.init).toHaveBeenCalledWith(
				expect.objectContaining({ ssrfBridge: egressFilter }),
			);
		});

		it('should report the expiry in epoch milliseconds, from expires_in', async () => {
			const before = Date.now();

			const result = await credential.getToken();

			expect(result?.expiresOnTimestamp).toBeGreaterThanOrEqual(before + 3599 * 1000);
			expect(result?.expiresOnTimestamp).toBeLessThanOrEqual(Date.now() + 3599 * 1000);
		});

		it('should fall back to expires_on, which the v1 endpoint sends as an epoch second', async () => {
			mockGetToken.mockResolvedValueOnce({
				data: { access_token: 'fresh-test-token', expires_on: '1790000000' },
			});

			const result = await credential.getToken();

			expect(result?.expiresOnTimestamp).toBe(1790000000 * 1000);
		});

		it('should prefer expires_in when the response carries both', async () => {
			mockGetToken.mockResolvedValueOnce({
				data: { access_token: 'fresh-test-token', expires_in: '3599', expires_on: '1790000000' },
			});
			const before = Date.now();

			const result = await credential.getToken();

			expect(result?.expiresOnTimestamp).toBeGreaterThanOrEqual(before + 3599 * 1000);
			expect(result?.expiresOnTimestamp).toBeLessThanOrEqual(Date.now() + 3599 * 1000);
		});

		it('should report an unreadable expiry as already expired, rather than caching forever', async () => {
			mockGetToken.mockResolvedValueOnce({ data: { access_token: 'fresh-test-token' } });
			const before = Date.now();

			const result = await credential.getToken();

			expect(result?.expiresOnTimestamp).toBeGreaterThanOrEqual(before);
			expect(result?.expiresOnTimestamp).toBeLessThanOrEqual(Date.now());
		});

		it('should not require oauthTokenData', async () => {
			const withoutBrowserToken = { ...mockCredential };
			delete withoutBrowserToken.oauthTokenData;
			credential = new N8nOAuth2TokenCredential(
				mockNode,
				withoutBrowserToken as AzureEntraCognitiveServicesOAuth2ApiCredential,
			);

			await expect(credential.getToken()).resolves.toEqual(
				expect.objectContaining({ token: 'fresh-test-token' }),
			);
		});

		it('should wrap a token-endpoint failure in a NodeOperationError', async () => {
			mockGetToken.mockRejectedValueOnce(new Error('invalid_client'));

			await expect(credential.getToken()).rejects.toThrow(NodeOperationError);
		});

		// The credential pins the v1.0 URL, but an admin overwrite can point it at v2.0, which
		// reads the audience from `scope` and rejects `resource`.
		describe('on the v2.0 token endpoint', () => {
			const v2TokenUrl = `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`;
			const initOptions = (): ClientOAuth2Options => MockClientOAuth2.init.mock.calls[0][0];

			it('requests the audience as a .default scope, without resource', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					accessTokenUrl: v2TokenUrl,
				});

				await credential.getToken();

				expect(initOptions().scopes).toEqual([`${AZURE_OPENAI_INFERENCE_AUDIENCE}/.default`]);
				expect(initOptions().additionalBodyProperties).toBeUndefined();
				expect(initOptions().accessTokenUri).toBe(v2TokenUrl);
			});

			it('requests the audience passed to the constructor', async () => {
				credential = new N8nOAuth2TokenCredential(
					mockNode,
					{ ...mockCredential, accessTokenUrl: v2TokenUrl },
					AZURE_AI_FOUNDRY_AUDIENCE,
				);

				await credential.getToken();

				expect(initOptions().scopes).toEqual([`${AZURE_AI_FOUNDRY_AUDIENCE}/.default`]);
			});

			it('still hands the egress filter to the token client', async () => {
				const egressFilter = vi.fn();
				credential = new N8nOAuth2TokenCredential(
					mockNode,
					{ ...mockCredential, accessTokenUrl: v2TokenUrl },
					undefined,
					egressFilter as never,
				);

				await credential.getToken();

				expect(initOptions().ssrfBridge).toBe(egressFilter);
			});

			it('still reports the expiry in epoch milliseconds', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					accessTokenUrl: v2TokenUrl,
				});
				const before = Date.now();

				const result = await credential.getToken();

				expect(result?.expiresOnTimestamp).toBeGreaterThanOrEqual(before + 3599 * 1000);
			});

			it('still refuses a multi-tenant alias before contacting Entra', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					accessTokenUrl: v2TokenUrl,
					tenantId: 'organizations',
				});

				await expect(credential.getToken()).rejects.toThrow('Tenant ID cannot be "organizations"');
				expect(mockGetToken).not.toHaveBeenCalled();
			});
		});

		// A gateway can validate tokens issued to its own app registration rather than to
		// Cognitive Services.
		describe('with custom scopes behind API Management', () => {
			const gatewayCredential = {
				useApim: true,
				apimBasePath: 'https://my-apim.azure-api.net',
				customScopes: true,
				scope: 'openid offline_access api://gateway-app/.default',
			};
			const initOptions = (): ClientOAuth2Options => MockClientOAuth2.init.mock.calls[0][0];

			it('requests the custom audience as resource on v1.0', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayCredential,
				});

				await credential.getToken();

				expect(initOptions().additionalBodyProperties).toEqual({ resource: 'api://gateway-app' });
			});

			it('requests the custom audience as a .default scope on v2.0', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayCredential,
					accessTokenUrl: `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
				});

				await credential.getToken();

				expect(initOptions().scopes).toEqual(['api://gateway-app/.default']);
				expect(initOptions().additionalBodyProperties).toBeUndefined();
			});

			it('keeps the default audience when the scopes name no resource', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayCredential,
					scope: 'openid offline_access',
				});

				await credential.getToken();

				expect(initOptions().additionalBodyProperties).toEqual({
					resource: `${AZURE_OPENAI_INFERENCE_AUDIENCE}/`,
				});
			});

			it('keeps the default audience without API Management', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayCredential,
					useApim: false,
				});

				await credential.getToken();

				expect(initOptions().additionalBodyProperties).toEqual({
					resource: `${AZURE_OPENAI_INFERENCE_AUDIENCE}/`,
				});
			});

			it('never replaces the Foundry audience the deployments listing needs', async () => {
				credential = new N8nOAuth2TokenCredential(
					mockNode,
					{ ...mockCredential, ...gatewayCredential },
					AZURE_AI_FOUNDRY_AUDIENCE,
				);

				await credential.getToken();

				expect(initOptions().additionalBodyProperties).toEqual({
					resource: `${AZURE_AI_FOUNDRY_AUDIENCE}/`,
				});
			});
		});
	});

	describe('through getBearerTokenProvider', () => {
		it('should mint one token for many calls', async () => {
			const provider = getBearerTokenProvider(
				credential,
				`${AZURE_OPENAI_INFERENCE_AUDIENCE}/.default`,
			);

			await expect(provider()).resolves.toBe('fresh-test-token');
			await expect(provider()).resolves.toBe('fresh-test-token');
			await expect(provider()).resolves.toBe('fresh-test-token');

			expect(mockGetToken).toHaveBeenCalledTimes(1);
		});

		it('should serve the old token while it refreshes near expiry', async () => {
			mockGetToken
				.mockResolvedValueOnce({ data: { access_token: 'first-token', expires_in: '30' } })
				.mockResolvedValueOnce({ data: { access_token: 'second-token', expires_in: '3599' } });
			const provider = getBearerTokenProvider(
				credential,
				`${AZURE_OPENAI_INFERENCE_AUDIENCE}/.default`,
			);

			await expect(provider()).resolves.toBe('first-token');
			await expect(provider()).resolves.toBe('first-token');

			expect(mockGetToken).toHaveBeenCalledTimes(2);
		});
	});

	describe('getDeploymentDetails', () => {
		it('should return deployment details from credentials', async () => {
			// Act
			const result = await credential.getDeploymentDetails();

			// Assert
			expect(result).toEqual({
				apiVersion: '2023-05-15',
				endpoint: 'https://test.openai.azure.com',
				resourceName: 'test-resource',
			});
		});

		it('should leave a missing endpoint undefined', async () => {
			delete mockCredential.endpoint;
			credential = new N8nOAuth2TokenCredential(mockNode, mockCredential);

			const result = await credential.getDeploymentDetails();

			expect(result.endpoint).toBeUndefined();
		});

		it('should return the Foundry endpoint when endpointType is foundry', async () => {
			mockCredential.endpointType = 'foundry';
			mockCredential.foundryEndpoint = 'https://test.services.ai.azure.com/openai/v1';
			credential = new N8nOAuth2TokenCredential(mockNode, mockCredential);

			const result = await credential.getDeploymentDetails();

			expect(result).toEqual({
				apiVersion: '2023-05-15',
				endpoint: 'https://test.services.ai.azure.com/openai/v1',
				resourceName: 'test-resource',
				endpointType: 'foundry',
				foundryEndpoint: 'https://test.services.ai.azure.com/openai/v1',
			});
		});

		describe('with API Management', () => {
			const gatewayFields = {
				useApim: true,
				apimBasePath: 'https://my-apim.azure-api.net/',
				apimQueryParams: { params: [{ name: 'subscription-key', value: 'query-secret' }] },
				apimHeaders: { headers: [{ name: 'Ocp-Apim-Subscription-Key', value: 'header-secret' }] },
			};
			const apim = {
				basePath: 'https://my-apim.azure-api.net',
				queryParams: { 'subscription-key': 'query-secret' },
				headers: { 'Ocp-Apim-Subscription-Key': 'header-secret' },
			};

			it('should carry the gateway for a classic credential, with no placeholder resource', async () => {
				// The resource fields are hidden in gateway mode, so the runtime does not pass them
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayFields,
					endpoint: undefined,
					resourceName: undefined,
				});

				const result = await credential.getDeploymentDetails();

				expect(result).toEqual({
					apiVersion: '2023-05-15',
					endpoint: undefined,
					resourceName: '',
					apim,
				});
			});

			it('should carry the gateway for a Foundry credential', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayFields,
					endpointType: 'foundry',
				});

				const result = await credential.getDeploymentDetails();

				expect(result).toEqual(expect.objectContaining({ endpointType: 'foundry', apim }));
			});

			it('should not carry a gateway when API Management is off', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayFields,
					useApim: false,
				});

				const result = await credential.getDeploymentDetails();

				expect(result).not.toHaveProperty('apim');
			});

			it('should require the gateway URL', async () => {
				credential = new N8nOAuth2TokenCredential(mockNode, {
					...mockCredential,
					...gatewayFields,
					apimBasePath: '',
				});

				await expect(credential.getDeploymentDetails()).rejects.toThrow(
					'APIM Endpoint is missing in the selected credential',
				);
			});
		});
	});
});
