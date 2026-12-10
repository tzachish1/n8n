import { NodeHelpers, type INodeParameters } from 'n8n-workflow';

import { AzureEntraCognitiveServicesOAuth2Api } from '../AzureEntraCognitiveServicesOAuth2Api.credentials';

describe('AzureEntraCognitiveServicesOAuth2Api Credential', () => {
	const credential = new AzureEntraCognitiveServicesOAuth2Api();

	const property = (name: string) => credential.properties.find((p) => p.name === name);

	// What the runtime does to stored data before a node reads it: fill defaults and drop
	// fields that are not displayed.
	const resolve = (data: INodeParameters) =>
		NodeHelpers.getNodeParameters(credential.properties, data, true, false, null, null);

	it('signs in as the app, so the grant is client credentials', () => {
		expect(property('grantType')).toEqual(
			expect.objectContaining({ type: 'hidden', default: 'clientCredentials' }),
		);
	});

	it('gates an optional project field behind the foundry endpoint type', () => {
		expect(property('project')).toEqual(
			expect.objectContaining({
				type: 'string',
				default: '',
				displayOptions: expect.objectContaining({ show: { endpointType: ['foundry'] } }),
			}),
		);
		expect(property('project')?.required).toBeFalsy();
	});

	it('hides the body-properties fields the node builds for itself', () => {
		expect(property('sendAdditionalBodyProperties')).toEqual(
			expect.objectContaining({ type: 'hidden' }),
		);
		expect(property('additionalBodyProperties')).toEqual(
			expect.objectContaining({ type: 'hidden' }),
		);
	});

	describe('API Management', () => {
		it('keeps API Management off by default', () => {
			expect(property('useApim')).toEqual(
				expect.objectContaining({ type: 'boolean', default: false }),
			);
		});

		it.each(['apimBasePath', 'apimQueryParams', 'apimHeaders'])(
			'shows %s only when API Management is on',
			(name) => {
				expect(property(name)?.displayOptions).toEqual({ show: { useApim: [true] } });
			},
		);

		it('keeps the collection shapes saved credentials hold', () => {
			expect(property('apimQueryParams')).toEqual(
				expect.objectContaining({
					type: 'fixedCollection',
					options: [
						expect.objectContaining({
							name: 'params',
							values: [
								expect.objectContaining({ name: 'name' }),
								expect.objectContaining({ name: 'value', typeOptions: { password: true } }),
							],
						}),
					],
				}),
			);
			expect(property('apimHeaders')).toEqual(
				expect.objectContaining({
					type: 'fixedCollection',
					options: [
						expect.objectContaining({
							name: 'headers',
							values: [
								expect.objectContaining({ name: 'name' }),
								expect.objectContaining({ name: 'value', typeOptions: { password: true } }),
							],
						}),
					],
				}),
			);
		});

		it.each(['resourceName', 'endpoint', 'foundryEndpoint', 'project'])(
			'hides %s while requests go through the gateway',
			(name) => {
				expect(property(name)?.displayOptions?.hide).toEqual({ useApim: [true] });
			},
		);

		it('offers custom scopes only with API Management', () => {
			expect(property('customScopes')).toEqual(
				expect.objectContaining({
					type: 'boolean',
					default: false,
					displayOptions: { show: { useApim: [true] } },
				}),
			);
			expect(property('enabledScopes')?.displayOptions).toEqual({
				show: { useApim: [true], customScopes: [true] },
			});
		});

		it('exposes Approved Models for every endpoint type', () => {
			expect(property('approvedModels')).toEqual(
				expect.objectContaining({ type: 'string', default: '' }),
			);
			expect(property('approvedModels')?.displayOptions).toBeUndefined();
		});
	});

	describe('saved credentials', () => {
		const tenantId = '8f2a1b3c-4d5e-6f70-8192-a3b4c5d6e7f8';

		// The shape the fork saved before the endpoint type existed.
		const savedApimCredential: INodeParameters = {
			grantType: 'authorizationCode',
			apiVersion: '2025-03-01-preview',
			tenantId,
			useApim: true,
			apimBasePath: 'https://my-apim.azure-api.net',
			apimQueryParams: { params: [{ name: 'subscription-key', value: 'query-secret' }] },
			apimHeaders: { headers: [{ name: 'Ocp-Apim-Subscription-Key', value: 'header-secret' }] },
			approvedModels: 'gpt-4o,gpt-4o-mini',
			resourceName: 'old-resource',
			customScopes: true,
			enabledScopes: 'api://gateway-app/.default',
		};

		it('resolves an API Management credential as classic, with every gateway field intact', () => {
			const resolved = resolve(savedApimCredential);

			expect(resolved).toEqual(
				expect.objectContaining({
					endpointType: 'classic',
					apiVersion: '2025-03-01-preview',
					useApim: true,
					apimBasePath: 'https://my-apim.azure-api.net',
					apimQueryParams: { params: [{ name: 'subscription-key', value: 'query-secret' }] },
					apimHeaders: {
						headers: [{ name: 'Ocp-Apim-Subscription-Key', value: 'header-secret' }],
					},
					approvedModels: 'gpt-4o,gpt-4o-mini',
					customScopes: true,
					enabledScopes: 'api://gateway-app/.default',
				}),
			);
			// Hidden in gateway mode, so it cannot build a competing resource URL
			expect(resolved).not.toHaveProperty('resourceName');
		});

		it('resolves a direct credential with its resource and without custom scopes', () => {
			const resolved = resolve({
				...savedApimCredential,
				useApim: false,
				endpoint: 'https://old-resource.openai.azure.com',
			});

			expect(resolved).toEqual(
				expect.objectContaining({
					useApim: false,
					resourceName: 'old-resource',
					endpoint: 'https://old-resource.openai.azure.com',
				}),
			);
			expect(resolved).not.toHaveProperty('apimBasePath');
			expect(resolved).not.toHaveProperty('customScopes');
			expect(resolved).not.toHaveProperty('enabledScopes');
		});

		it('resolves a credential saved before API Management existed exactly as before', () => {
			const resolved = resolve({
				endpointType: 'foundry',
				foundryEndpoint: 'https://res.services.ai.azure.com/openai/v1',
				project: 'my-project',
				tenantId,
			});

			expect(resolved).toEqual(
				expect.objectContaining({
					endpointType: 'foundry',
					foundryEndpoint: 'https://res.services.ai.azure.com/openai/v1',
					project: 'my-project',
					useApim: false,
					approvedModels: '',
				}),
			);
		});
	});
});
