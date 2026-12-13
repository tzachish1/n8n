import type { ICredentialType, INodeProperties } from 'n8n-workflow';

import { azureApimCredentialProperties, azureApprovedModelsProperty } from '../utils/azure-apim';

const defaultScopes = ['openid', 'offline_access'];

export class AzureEntraCognitiveServicesOAuth2Api implements ICredentialType {
	name = 'azureEntraCognitiveServicesOAuth2Api';

	// eslint-disable-next-line n8n-nodes-base/cred-class-field-display-name-missing-oauth2
	displayName = 'Microsoft Foundry (Entra ID)';

	extends = ['oAuth2Api'];

	documentationUrl =
		'https://docs.n8n.io/integrations/builtin/credentials/azureopenai/#using-azure-entra-id-oauth2';

	properties: INodeProperties[] = [
		{
			displayName: 'Grant Type',
			name: 'grantType',
			type: 'hidden',
			default: 'clientCredentials',
		},
		{
			displayName: 'Endpoint Type',
			name: 'endpointType',
			type: 'options',
			options: [
				{ name: 'Classic', value: 'classic' },
				{ name: 'Microsoft Foundry', value: 'foundry' },
			],
			default: 'classic',
			description:
				'Classic targets *.openai.azure.com (resource name + deployment-based URLs). Microsoft Foundry targets *.services.ai.azure.com/openai/v1 (full endpoint URL).',
		},
		{
			displayName: 'Resource Name',
			name: 'resourceName',
			type: 'string',
			required: true,
			default: '',
			displayOptions: { show: { endpointType: ['classic'] }, hide: { useApim: [true] } },
		},
		{
			displayName: 'API Version',
			name: 'apiVersion',
			type: 'string',
			required: true,
			default: '2025-03-01-preview',
			displayOptions: { show: { endpointType: ['classic'] } },
		},
		{
			displayName: 'Endpoint',
			name: 'foundryEndpoint',
			type: 'string',
			required: true,
			default: '',
			placeholder: 'https://<resource>.services.ai.azure.com/openai/v1',
			displayOptions: { show: { endpointType: ['foundry'] }, hide: { useApim: [true] } },
			hint: 'The full Microsoft Foundry OpenAI-compatible base URL.',
		},
		{
			displayName: 'Project',
			name: 'project',
			type: 'string',
			default: '',
			displayOptions: { show: { endpointType: ['foundry'] }, hide: { useApim: [true] } },
			description:
				'Optional. The Microsoft Foundry project that owns your deployments. n8n uses it to list the deployments. The project overview page in the Foundry portal shows the name.',
		},
		{
			displayName: 'Endpoint',
			name: 'endpoint',
			type: 'string',
			default: undefined,
			placeholder: 'https://<resource>.openai.azure.com',
			displayOptions: { show: { endpointType: ['classic'] }, hide: { useApim: [true] } },
			hint: 'Optional. Defaults to https://<resourceName>.openai.azure.com.',
		},
		{
			displayName: 'Tenant ID',
			name: 'tenantId',
			type: 'string',
			required: true,
			default: '',
			// The node signs in as the application. Entra issues an app-only token for a named
			// tenant only, so the `common` multi-tenant alias cannot be used here.
			description: 'The Directory (tenant) ID of the Entra app registration',
			placeholder: 'e.g. xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
		},
		...azureApimCredentialProperties(),
		azureApprovedModelsProperty(),
		{
			displayName: 'Authorization URL',
			name: 'authUrl',
			type: 'hidden',
			default: '=https://login.microsoftonline.com/{{$self["tenantId"]}}/oauth2/authorize',
		},
		{
			displayName: 'Access Token URL',
			name: 'accessTokenUrl',
			type: 'hidden',
			default: '=https://login.microsoftonline.com/{{$self["tenantId"]}}/oauth2/token',
		},
		{
			displayName: 'Send Additional Body Properties',
			name: 'sendAdditionalBodyProperties',
			type: 'hidden',
			default: false,
		},
		{
			displayName: 'Additional Body Properties',
			name: 'additionalBodyProperties',
			type: 'hidden',
			default:
				'{"grant_type": "client_credentials", "resource": "https://cognitiveservices.azure.com/"}',
		},
		{
			displayName: 'Authentication',
			name: 'authentication',
			type: 'hidden',
			default: 'body',
		},
		{
			// Offered only with API Management, where the scope names the token audience for a
			// gateway that validates its own app registration. Elsewhere it is not displayed, so the
			// runtime drops it and the `scope` expression below falls back to the default.
			displayName: 'Custom Scopes',
			name: 'customScopes',
			type: 'boolean',
			default: false,
			displayOptions: { show: { useApim: [true] } },
			description:
				'Whether to request the token for a custom audience instead of https://cognitiveservices.azure.com',
		},
		{
			displayName: 'Auth URI Query Parameters',
			name: 'authQueryParameters',
			type: 'hidden',
			default: '',
			description:
				'For some services additional query parameters have to be set which can be defined here',
			placeholder: '',
		},
		{
			displayName: 'Enabled Scopes',
			name: 'enabledScopes',
			type: 'string',
			default: defaultScopes.join(' '),
			placeholder: 'api://00000000-0000-0000-0000-000000000000/.default',
			displayOptions: { show: { useApim: [true], customScopes: [true] } },
			description:
				'Space-separated scopes. The first one that is not an OpenID scope sets the token audience.',
		},
		{
			displayName: 'Scope',
			name: 'scope',
			type: 'hidden',
			default: '={{ $self.customScopes ? $self.enabledScopes : "' + defaultScopes.join(' ') + '"}}',
		},
	];
}
