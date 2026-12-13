import { NodeHelpers, type INodeParameters } from 'n8n-workflow';

import { AzureOpenAiApi } from '../AzureOpenAiApi.credentials';

function propertyNamedWithDisplayOptions(name: string, show: Record<string, unknown[]>) {
	return expect.objectContaining({
		name,
		displayOptions: expect.objectContaining({ show }),
	});
}

describe('AzureOpenAiApi Credential', () => {
	const azureOpenAiApi = new AzureOpenAiApi();

	it('exposes an endpointType selector defaulting to classic', () => {
		expect(azureOpenAiApi.properties).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'endpointType',
					type: 'options',
					default: 'classic',
				}),
			]),
		);
	});

	it('gates resourceName and apiVersion behind the classic endpoint type', () => {
		expect(azureOpenAiApi.properties).toEqual(
			expect.arrayContaining([
				propertyNamedWithDisplayOptions('resourceName', { endpointType: ['classic'] }),
				propertyNamedWithDisplayOptions('apiVersion', { endpointType: ['classic'] }),
			]),
		);
	});

	it('gates the required foundry endpoint behind the foundry endpoint type', () => {
		expect(azureOpenAiApi.properties).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: 'foundryEndpoint',
					required: true,
					displayOptions: expect.objectContaining({ show: { endpointType: ['foundry'] } }),
				}),
			]),
		);
	});

	it('gates an optional project field behind the foundry endpoint type', () => {
		const project = azureOpenAiApi.properties.find((p) => p.name === 'project');
		expect(project).toEqual(
			expect.objectContaining({
				type: 'string',
				default: '',
				displayOptions: expect.objectContaining({ show: { endpointType: ['foundry'] } }),
			}),
		);
		expect(project?.required).toBeFalsy();
	});

	it('exposes apiKey as a required field independent of endpoint type', () => {
		expect(azureOpenAiApi.properties).toEqual(
			expect.arrayContaining([expect.objectContaining({ name: 'apiKey', required: true })]),
		);
	});

	it('has exactly one endpointType selector and two endpoint definitions (classic + foundry)', () => {
		const endpointTypeProps = azureOpenAiApi.properties.filter((p) => p.name === 'endpointType');
		const classicEndpointProps = azureOpenAiApi.properties.filter((p) => p.name === 'endpoint');
		const foundryEndpointProps = azureOpenAiApi.properties.filter(
			(p) => p.name === 'foundryEndpoint',
		);
		expect(endpointTypeProps).toHaveLength(1);
		expect(classicEndpointProps).toHaveLength(1);
		expect(foundryEndpointProps).toHaveLength(1);
		// Distinct field names avoid duplicate-key render glitches in the modal.
		expect(classicEndpointProps[0]).toEqual(
			expect.objectContaining({
				displayOptions: expect.objectContaining({ show: { endpointType: ['classic'] } }),
			}),
		);
		expect(foundryEndpointProps[0]).toEqual(
			expect.objectContaining({
				displayOptions: expect.objectContaining({ show: { endpointType: ['foundry'] } }),
			}),
		);
	});

	describe('API Management and Approved Models', () => {
		const property = (name: string) => azureOpenAiApi.properties.find((p) => p.name === name);
		// What the runtime does to stored data: fill defaults and drop fields that are not displayed.
		const resolve = (data: INodeParameters) =>
			NodeHelpers.getNodeParameters(azureOpenAiApi.properties, data, true, false, null, null);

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

		it.each(['resourceName', 'endpoint', 'foundryEndpoint', 'project'])(
			'hides %s while requests go through the gateway',
			(name) => {
				expect(property(name)?.displayOptions?.hide).toEqual({ useApim: [true] });
			},
		);

		it('keeps the API version for a classic gateway, which still needs ?api-version=', () => {
			expect(property('apiVersion')?.displayOptions).toEqual({
				show: { endpointType: ['classic'] },
			});
		});

		it('resolves a saved key credential that only has Approved Models exactly as before', () => {
			const resolved = resolve({
				apiKey: 'key',
				resourceName: 'my-resource',
				apiVersion: '2024-08-01-preview',
				approvedModels: 'gpt-4o, gpt-4o-mini',
			});

			expect(resolved).toEqual(
				expect.objectContaining({
					endpointType: 'classic',
					resourceName: 'my-resource',
					apiVersion: '2024-08-01-preview',
					useApim: false,
					approvedModels: 'gpt-4o, gpt-4o-mini',
				}),
			);
			expect(resolved).not.toHaveProperty('apimBasePath');
		});

		it('drops the resource fields of a gateway credential', () => {
			const resolved = resolve({
				apiKey: 'key',
				endpointType: 'foundry',
				foundryEndpoint: 'https://res.services.ai.azure.com/openai/v1',
				useApim: true,
				apimBasePath: 'https://my-apim.azure-api.net',
				apimHeaders: { headers: [{ name: 'Ocp-Apim-Subscription-Key', value: 'secret' }] },
			});

			expect(resolved).toEqual(
				expect.objectContaining({
					endpointType: 'foundry',
					useApim: true,
					apimBasePath: 'https://my-apim.azure-api.net',
					apimHeaders: { headers: [{ name: 'Ocp-Apim-Subscription-Key', value: 'secret' }] },
				}),
			);
			expect(resolved).not.toHaveProperty('foundryEndpoint');
		});
	});
});
