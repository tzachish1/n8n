import type { INodeProperties } from 'n8n-workflow';

/**
 * Azure API Management fields shared by both Microsoft Foundry credentials. Saved credentials
 * hold these names and the fixedCollection shapes (`params` / `headers` rows of `name` and
 * `value`), so none of them can be renamed.
 */
export function azureApimCredentialProperties(): INodeProperties[] {
	return [
		{
			displayName: 'Use APIM (Azure API Management)',
			name: 'useApim',
			type: 'boolean',
			default: false,
			description:
				'Whether to send requests through an Azure API Management gateway instead of directly to the Azure resource',
		},
		{
			displayName: 'APIM Endpoint',
			name: 'apimBasePath',
			type: 'string',
			required: true,
			default: '',
			placeholder: 'https://my-apim.azure-api.net',
			displayOptions: { show: { useApim: [true] } },
			description:
				'The gateway URL that stands in for the Azure resource. n8n appends the Azure path: /openai/deployments/{deployment} for Classic, /openai/v1 (or /anthropic for Claude) for Microsoft Foundry.',
		},
		{
			displayName: 'APIM Query Parameters',
			name: 'apimQueryParams',
			type: 'fixedCollection',
			typeOptions: { multipleValues: true },
			default: {},
			placeholder: 'Add Query Parameter',
			displayOptions: { show: { useApim: [true] } },
			description:
				'Query parameters to send with every model request (e.g. region). Avoid putting secrets in query parameters because gateways and proxies can log URLs; use APIM Headers (such as Ocp-Apim-Subscription-Key) for authentication keys.',
			options: [
				{
					name: 'params',
					displayName: 'Parameters',
					values: [
						{
							displayName: 'Name',
							name: 'name',
							type: 'string',
							default: '',
							placeholder: 'region',
						},
						{
							displayName: 'Value',
							name: 'value',
							type: 'string',
							typeOptions: { password: true },
							default: '',
						},
					],
				},
			],
		},
		{
			displayName: 'APIM Headers',
			name: 'apimHeaders',
			type: 'fixedCollection',
			typeOptions: { multipleValues: true },
			default: {},
			placeholder: 'Add Header',
			displayOptions: { show: { useApim: [true] } },
			description:
				'Headers to send with every model request, e.g. Ocp-Apim-Subscription-Key. Authorization, api-key and x-api-key come from the credential and are ignored here.',
			options: [
				{
					name: 'headers',
					displayName: 'Headers',
					values: [
						{
							displayName: 'Name',
							name: 'name',
							type: 'string',
							default: '',
							placeholder: 'Ocp-Apim-Subscription-Key',
						},
						{
							displayName: 'Value',
							name: 'value',
							type: 'string',
							typeOptions: { password: true },
							default: '',
						},
					],
				},
			],
		},
	];
}

export function azureApprovedModelsProperty(): INodeProperties {
	return {
		displayName: 'Approved Models',
		name: 'approvedModels',
		type: 'string',
		default: '',
		placeholder: 'gpt-4o,gpt-4o-mini,o3-mini',
		description:
			"Comma-separated deployment names for the node's deployment list. When set, the list shows only these and does not query Azure. Leave empty to list deployments from a Microsoft Foundry resource.",
	};
}
