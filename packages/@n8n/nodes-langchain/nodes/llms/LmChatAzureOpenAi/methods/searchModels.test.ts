import * as modelDiscovery from '@n8n/ai-utilities/model-discovery';
import type { ILoadOptionsFunctions, INode } from 'n8n-workflow';
import { mock } from 'vitest-mock-extended';

import { searchModels } from './searchModels';
import { AuthenticationType, AZURE_AI_FOUNDRY_AUDIENCE } from '../types';

const n8nOAuth2TokenCredentialSpy = vi.fn();
const getTokenSpy = vi.fn().mockResolvedValue({
	token: 'entra-token',
	expiresOnTimestamp: 1234567890,
});

vi.mock('../credentials/N8nOAuth2TokenCredential', () => ({
	N8nOAuth2TokenCredential: class N8nOAuth2TokenCredentialMock {
		constructor(...args: unknown[]) {
			n8nOAuth2TokenCredentialSpy(...args);
		}

		getToken = getTokenSpy;
	},
}));

const mockNode: INode = {
	id: '1',
	name: 'Mock node',
	typeVersion: 1,
	type: 'n8n-nodes-langchain.lmChatAzureOpenAi',
	position: [0, 0],
	parameters: {},
};

const mockModels: modelDiscovery.AzureDeploymentModel[] = [
	{ id: 'my-gpt4', name: 'my-gpt4-display', modelFamily: 'openai' },
];

describe('LmChatAzureOpenAi -> searchModels', () => {
	let ctx: ILoadOptionsFunctions;
	let listAzureOpenAiModelsSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		ctx = mock<ILoadOptionsFunctions>();
		ctx.getNode = vi.fn().mockReturnValue(mockNode);
		ctx.helpers.getSecureEgressFilter = vi.fn().mockReturnValue(vi.fn());
		listAzureOpenAiModelsSpy = vi
			.spyOn(modelDiscovery, 'listAzureOpenAiModels')
			.mockResolvedValue(mockModels);
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('rejects a classic api-key credential with a clear error (no data-plane deployments API)', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.ApiKey)
			.mockReturnValueOnce('');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'secret-key',
			resourceName: 'my-resource',
		});

		await expect(searchModels.call(ctx)).rejects.toThrow(
			'Only a Microsoft Foundry credential can list deployments',
		);

		expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
	});

	it('rejects a classic Entra ID credential with a clear error', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.EntraOAuth2)
			.mockReturnValueOnce('');
		ctx.getCredentials = vi.fn().mockResolvedValue({ resourceName: 'my-resource' });

		await expect(searchModels.call(ctx)).rejects.toThrow(
			'Only a Microsoft Foundry credential can list deployments',
		);

		expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
		expect(n8nOAuth2TokenCredentialSpy).not.toHaveBeenCalled();
	});

	it('asks for the project before it lists deployments', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.ApiKey)
			.mockReturnValueOnce('');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'secret-key',
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
		});

		await expect(searchModels.call(ctx)).rejects.toThrow(
			'Enter the Project in the node or in the credential to list its deployments',
		);

		expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
	});

	it('asks for the project before it requests an Entra token', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.EntraOAuth2)
			.mockReturnValueOnce('');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
		});

		await expect(searchModels.call(ctx)).rejects.toThrow(
			'Enter the Project in the node or in the credential to list its deployments',
		);

		expect(getTokenSpy).not.toHaveBeenCalled();
		expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
	});

	it('uses the project from an api-key credential when the node has none', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.ApiKey)
			.mockReturnValueOnce('');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'secret-key',
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
			project: 'credential-project',
		});

		await searchModels.call(ctx);

		expect(listAzureOpenAiModelsSpy).toHaveBeenCalledWith(
			expect.objectContaining({ project: 'credential-project' }),
		);
	});

	it('uses the project from an Entra ID credential when the node has none', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.EntraOAuth2)
			.mockReturnValueOnce('');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
			project: 'credential-project',
		});

		await searchModels.call(ctx);

		expect(listAzureOpenAiModelsSpy).toHaveBeenCalledWith(
			expect.objectContaining({ project: 'credential-project' }),
		);
	});

	it('prefers the node project over the credential project', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.ApiKey)
			.mockReturnValueOnce('node-project');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'secret-key',
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
			project: 'credential-project',
		});

		await searchModels.call(ctx);

		expect(listAzureOpenAiModelsSpy).toHaveBeenCalledWith(
			expect.objectContaining({ project: 'node-project' }),
		);
	});

	it('derives the base URL from the Foundry endpoint origin for an api-key credential', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.ApiKey)
			.mockReturnValueOnce('my-project');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'secret-key',
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
		});

		await searchModels.call(ctx);

		expect(listAzureOpenAiModelsSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: 'https://my-resource.services.ai.azure.com',
				project: 'my-project',
				headers: { 'api-key': 'secret-key' },
			}),
		);
	});

	it('mints a bearer token for a Foundry credential with Entra ID authentication', async () => {
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.EntraOAuth2)
			.mockReturnValueOnce('my-project');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
		});

		await searchModels.call(ctx);

		expect(listAzureOpenAiModelsSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				baseURL: 'https://my-resource.services.ai.azure.com',
				headers: { Authorization: 'Bearer entra-token' },
			}),
		);
		// The egress filter reaches the token mint, not just the model-list fetch.
		expect(n8nOAuth2TokenCredentialSpy).toHaveBeenCalledWith(
			mockNode,
			expect.anything(),
			AZURE_AI_FOUNDRY_AUDIENCE,
			ctx.helpers.getSecureEgressFilter(),
		);
	});

	it('throws when the Entra token cannot be retrieved', async () => {
		getTokenSpy.mockResolvedValueOnce(null);
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.EntraOAuth2)
			.mockReturnValueOnce('my-project');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
		});

		await expect(searchModels.call(ctx)).rejects.toThrow('Failed to retrieve access token');
	});

	it('filters results by the search term', async () => {
		listAzureOpenAiModelsSpy.mockResolvedValue([
			{ id: 'my-gpt4', name: 'my-gpt4-display', modelFamily: 'openai' },
			{ id: 'other-deployment', name: 'other-deployment-display', modelFamily: 'openai' },
		]);
		ctx.getNodeParameter = vi
			.fn()
			.mockReturnValueOnce(AuthenticationType.ApiKey)
			.mockReturnValueOnce('my-project');
		ctx.getCredentials = vi.fn().mockResolvedValue({
			apiKey: 'key',
			endpointType: 'foundry',
			foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
		});

		const result = await searchModels.call(ctx, 'gpt4');

		expect(result).toEqual({ results: [{ name: 'my-gpt4-display', value: 'my-gpt4' }] });
	});

	describe('Approved Models', () => {
		const sorted = [
			{ name: 'gpt-4o', value: 'gpt-4o' },
			{ name: 'gpt-4o-mini', value: 'gpt-4o-mini' },
			{ name: 'o3-mini', value: 'o3-mini' },
		];

		it('lists them for a classic api-key credential without calling Azure', async () => {
			ctx.getNodeParameter = vi
				.fn()
				.mockReturnValueOnce(AuthenticationType.ApiKey)
				.mockReturnValueOnce('');
			ctx.getCredentials = vi.fn().mockResolvedValue({
				apiKey: 'secret-key',
				resourceName: 'my-resource',
				approvedModels: 'o3-mini, gpt-4o-mini,gpt-4o',
			});

			const result = await searchModels.call(ctx);

			expect(result).toEqual({ results: sorted });
			expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
		});

		it('lists them for an Entra ID credential without requesting a token', async () => {
			ctx.getNodeParameter = vi
				.fn()
				.mockReturnValueOnce(AuthenticationType.EntraOAuth2)
				.mockReturnValueOnce('');
			ctx.getCredentials = vi.fn().mockResolvedValue({
				resourceName: 'my-resource',
				approvedModels: 'gpt-4o\ngpt-4o-mini\no3-mini',
			});

			const result = await searchModels.call(ctx);

			expect(result).toEqual({ results: sorted });
			expect(n8nOAuth2TokenCredentialSpy).not.toHaveBeenCalled();
			expect(getTokenSpy).not.toHaveBeenCalled();
			expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
		});

		it('lists them for an API Management credential', async () => {
			ctx.getNodeParameter = vi
				.fn()
				.mockReturnValueOnce(AuthenticationType.EntraOAuth2)
				.mockReturnValueOnce('');
			ctx.getCredentials = vi.fn().mockResolvedValue({
				endpointType: 'foundry',
				useApim: true,
				apimBasePath: 'https://my-apim.azure-api.net',
				approvedModels: 'gpt-4o',
			});

			const result = await searchModels.call(ctx);

			expect(result).toEqual({ results: [{ name: 'gpt-4o', value: 'gpt-4o' }] });
			expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
		});

		it('takes them over the Foundry deployments list', async () => {
			ctx.getNodeParameter = vi
				.fn()
				.mockReturnValueOnce(AuthenticationType.ApiKey)
				.mockReturnValueOnce('my-project');
			ctx.getCredentials = vi.fn().mockResolvedValue({
				apiKey: 'secret-key',
				endpointType: 'foundry',
				foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
				approvedModels: 'gpt-4o',
			});

			const result = await searchModels.call(ctx);

			expect(result).toEqual({ results: [{ name: 'gpt-4o', value: 'gpt-4o' }] });
			expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
		});

		it('filters them by the search term, ignoring case, and drops duplicates', async () => {
			ctx.getNodeParameter = vi
				.fn()
				.mockReturnValueOnce(AuthenticationType.ApiKey)
				.mockReturnValueOnce('');
			ctx.getCredentials = vi.fn().mockResolvedValue({
				apiKey: 'secret-key',
				approvedModels: 'gpt-4o-mini,O3-Mini,gpt-4o,gpt-4o-mini',
			});

			const result = await searchModels.call(ctx, 'GPT');

			expect(result).toEqual({
				results: [
					{ name: 'gpt-4o', value: 'gpt-4o' },
					{ name: 'gpt-4o-mini', value: 'gpt-4o-mini' },
				],
			});
		});

		it('falls through to the Foundry deployments list when only separators are set', async () => {
			ctx.getNodeParameter = vi
				.fn()
				.mockReturnValueOnce(AuthenticationType.ApiKey)
				.mockReturnValueOnce('my-project');
			ctx.getCredentials = vi.fn().mockResolvedValue({
				apiKey: 'secret-key',
				endpointType: 'foundry',
				foundryEndpoint: 'https://my-resource.services.ai.azure.com/openai/v1',
				approvedModels: ' , \n ',
			});

			const result = await searchModels.call(ctx);

			expect(listAzureOpenAiModelsSpy).toHaveBeenCalledWith(
				expect.objectContaining({ baseURL: 'https://my-resource.services.ai.azure.com' }),
			);
			expect(result).toEqual({ results: [{ name: 'my-gpt4-display', value: 'my-gpt4' }] });
		});

		it('still rejects a classic credential without them, and says how to add them', async () => {
			ctx.getNodeParameter = vi
				.fn()
				.mockReturnValueOnce(AuthenticationType.ApiKey)
				.mockReturnValueOnce('');
			ctx.getCredentials = vi.fn().mockResolvedValue({
				apiKey: 'secret-key',
				resourceName: 'my-resource',
				approvedModels: '',
			});

			await expect(searchModels.call(ctx)).rejects.toThrow("credential's Approved Models");
		});

		it.each([AuthenticationType.ApiKey, AuthenticationType.EntraOAuth2])(
			'asks for them on an API Management credential (%s) rather than calling the resource',
			async (authentication) => {
				ctx.getNodeParameter = vi.fn().mockReturnValueOnce(authentication).mockReturnValueOnce('');
				ctx.getCredentials = vi.fn().mockResolvedValue({
					apiKey: 'secret-key',
					endpointType: 'foundry',
					project: 'my-project',
					useApim: true,
					apimBasePath: 'https://my-apim.azure-api.net',
				});

				await expect(searchModels.call(ctx)).rejects.toThrow(
					'Deployments cannot be listed through API Management',
				);
				expect(getTokenSpy).not.toHaveBeenCalled();
				expect(listAzureOpenAiModelsSpy).not.toHaveBeenCalled();
			},
		);
	});
});
