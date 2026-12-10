/* eslint-disable @typescript-eslint/unbound-method */
import { createMockExecuteFunction } from 'n8n-nodes-base/test/nodes/Helpers';
import type { INode, ISupplyDataFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { setupApiKeyAuthentication } from '../credentials/api-key';

describe('setupApiKeyAuthentication', () => {
	let ctx: ISupplyDataFunctions;

	beforeEach(() => {
		const mockNode: INode = {
			id: '1',
			name: 'Mock node',
			typeVersion: 2,
			type: 'n8n-nodes-base.mock',
			position: [0, 0],
			parameters: {},
		};
		ctx = createMockExecuteFunction<ISupplyDataFunctions>({}, mockNode);
		ctx.logger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		};
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('should return valid configuration when API key is provided', async () => {
		// Arrange
		const mockCredentials = {
			apiKey: 'test-api-key',
			resourceName: 'test-resource',
			apiVersion: '2023-05-15',
			endpoint: 'https://test.openai.azure.com',
		};

		ctx.getCredentials = vi.fn().mockResolvedValue(mockCredentials);
		// Act
		const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');
		// Assert
		expect(result).toEqual({
			azureOpenAIApiKey: 'test-api-key',
			azureOpenAIApiInstanceName: 'test-resource',
			azureOpenAIApiVersion: '2023-05-15',
			azureOpenAIEndpoint: 'https://test.openai.azure.com',
		});
		expect(ctx.getCredentials).toHaveBeenCalledWith('testCredential');
	});

	it('should remove a trailing slash from the classic endpoint', async () => {
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'test-api-key',
			resourceName: 'test-resource',
			apiVersion: '2023-05-15',
			endpoint: 'https://test.openai.azure.com/',
		});

		const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

		expect(result).toEqual({
			azureOpenAIApiKey: 'test-api-key',
			azureOpenAIApiInstanceName: 'test-resource',
			azureOpenAIApiVersion: '2023-05-15',
			azureOpenAIEndpoint: 'https://test.openai.azure.com',
		});
	});

	it('should return a Foundry base URL when endpointType is foundry', async () => {
		const mockCredentials = {
			apiKey: 'test-api-key',
			endpointType: 'foundry',
			foundryEndpoint: 'https://test.services.ai.azure.com/openai/v1',
		};

		ctx.getCredentials = vi.fn().mockResolvedValue(mockCredentials);

		const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

		expect(result).toEqual({
			azureOpenAIApiKey: 'test-api-key',
			azureOpenAIApiInstanceName: '',
			azureOpenAIApiVersion: '',
			azureOpenAIEndpoint: 'https://test.services.ai.azure.com/openai/v1',
			azureFoundryBaseURL: 'https://test.services.ai.azure.com/openai/v1',
		});
	});

	it('should throw NodeOperationError when a classic credential is missing resourceName', async () => {
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'test-api-key',
			apiVersion: '2023-05-15',
		});

		await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
			'Resource Name and API Version are required for a classic Azure OpenAI credential.',
		);
	});

	it('should throw NodeOperationError when a classic credential is missing apiVersion', async () => {
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'test-api-key',
			resourceName: 'test-resource',
		});

		await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
			'Resource Name and API Version are required for a classic Azure OpenAI credential.',
		);
	});

	it('should throw NodeOperationError when API key is missing', async () => {
		// Arrange
		const mockCredentials = {
			// No apiKey
			resourceName: 'test-resource',
			apiVersion: '2023-05-15',
		};

		ctx.getCredentials = vi.fn().mockResolvedValue(mockCredentials);

		// Act & Assert
		await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
			NodeOperationError,
		);
	});

	it('should throw NodeOperationError when credential retrieval fails', async () => {
		// Arrange
		const testError = new Error('Credential fetch failed');
		ctx.getCredentials = vi.fn().mockRejectedValue(testError);

		// Act & Assert
		await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
			NodeOperationError,
		);
	});

	describe('API Management', () => {
		// Resource fields are hidden in gateway mode, so the runtime does not pass them.
		const classicGateway = {
			apiKey: 'test-api-key',
			apiVersion: '2024-08-01-preview',
			useApim: true,
			apimBasePath: 'https://my-apim.azure-api.net/my-api/',
			apimQueryParams: { params: [{ name: 'subscription-key', value: 'query-secret' }] },
			apimHeaders: { headers: [{ name: 'Ocp-Apim-Subscription-Key', value: 'header-secret' }] },
		};

		it('should point a classic credential at the gateway and clear the instance name', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue(classicGateway);

			const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

			expect(result).toEqual({
				azureOpenAIApiKey: 'test-api-key',
				azureOpenAIApiInstanceName: '',
				azureOpenAIApiVersion: '2024-08-01-preview',
				azureOpenAIEndpoint: 'https://my-apim.azure-api.net/my-api',
				apim: {
					basePath: 'https://my-apim.azure-api.net/my-api',
					queryParams: { 'subscription-key': 'query-secret' },
					headers: { 'Ocp-Apim-Subscription-Key': 'header-secret' },
				},
			});
		});

		it('should append the Foundry path to the gateway for a Foundry credential', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({
				...classicGateway,
				endpointType: 'foundry',
				apimBasePath: 'https://my-apim.azure-api.net/my-api',
			});

			const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

			expect(result).toEqual(
				expect.objectContaining({
					azureOpenAIApiInstanceName: '',
					azureOpenAIApiVersion: '',
					azureOpenAIEndpoint: 'https://my-apim.azure-api.net/my-api/openai/v1',
					azureFoundryBaseURL: 'https://my-apim.azure-api.net/my-api/openai/v1',
				}),
			);
		});

		it('should not double the Foundry path when the gateway URL already has it', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({
				...classicGateway,
				endpointType: 'foundry',
				apimBasePath: 'https://my-apim.azure-api.net/openai/v1/',
			});

			const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

			expect(result.azureFoundryBaseURL).toBe('https://my-apim.azure-api.net/openai/v1');
		});

		it('should ignore the gateway fields when API Management is off', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({
				...classicGateway,
				useApim: false,
				resourceName: 'test-resource',
			});

			const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

			expect(result).toEqual({
				azureOpenAIApiKey: 'test-api-key',
				azureOpenAIApiInstanceName: 'test-resource',
				azureOpenAIApiVersion: '2024-08-01-preview',
				azureOpenAIEndpoint: undefined,
			});
		});

		it('should not let a gateway header replace the auth header', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({
				...classicGateway,
				apimHeaders: {
					headers: [
						{ name: 'api-key', value: 'other-key' },
						{ name: 'Authorization', value: 'Bearer other' },
						{ name: 'X-Api-Key', value: 'other' },
						{ name: 'Ocp-Apim-Subscription-Key', value: 'header-secret' },
					],
				},
			});

			const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

			expect(result.apim?.headers).toEqual({ 'Ocp-Apim-Subscription-Key': 'header-secret' });
		});

		it('should skip rows without a name or a value', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({
				...classicGateway,
				apimQueryParams: {
					params: [
						{ name: 'Valid', value: 'yes' },
						{ name: '', value: 'no-name' },
						{ name: 'no-value', value: '' },
					],
				},
				apimHeaders: {},
			});

			const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

			expect(result.apim).toEqual({
				basePath: 'https://my-apim.azure-api.net/my-api',
				queryParams: { Valid: 'yes' },
				headers: {},
			});
		});

		it('should require the gateway URL', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({ ...classicGateway, apimBasePath: ' ' });

			await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
				'APIM Endpoint is missing in the selected credential',
			);
		});

		it('should refuse a gateway URL that is not http(s)', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({
				...classicGateway,
				apimBasePath: 'my-apim.azure-api.net',
			});

			await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
				'APIM Endpoint in the selected credential is not a URL',
			);
		});

		it('should refuse a plain http gateway URL on a remote host', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({
				...classicGateway,
				apimBasePath: 'http://my-apim.azure-api.net/my-api',
			});

			await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
				'APIM Endpoint in the selected credential must use HTTPS',
			);
		});

		it.each(['http://localhost:8080/my-api', 'http://127.0.0.1:8080', 'http://[::1]:8080'])(
			'should accept a plain http gateway URL on the local host (%s)',
			async (apimBasePath) => {
				ctx.getCredentials = vi.fn().mockResolvedValue({ ...classicGateway, apimBasePath });

				const result = await setupApiKeyAuthentication.call(ctx, 'testCredential');

				expect(result.apim?.basePath).toBe(apimBasePath);
			},
		);

		it('should still require the API version for a classic gateway', async () => {
			ctx.getCredentials = vi.fn().mockResolvedValue({ ...classicGateway, apiVersion: '' });

			await expect(setupApiKeyAuthentication.call(ctx, 'testCredential')).rejects.toThrow(
				'API Version is required for a classic Azure OpenAI credential.',
			);
		});
	});
});
