import type { ICredentialType, INodeProperties, Icon } from 'n8n-workflow';

/**
 * Microsoft Graph with the client credentials grant, for unattended workflows
 * that run as the app registration rather than a user. Permissions are admin-
 * consented application permissions; `.default` requests all of them, and the
 * `oAuth2Api` helper re-mints the token on expiry since there is no refresh token.
 */
export class MicrosoftGraphAppOnlyOAuth2Api implements ICredentialType {
	name = 'microsoftGraphAppOnlyOAuth2Api';

	extends = ['oAuth2Api'];

	icon: Icon = 'file:icons/Microsoft.svg';

	displayName = 'Microsoft Graph App-Only OAuth2 API';

	documentationUrl = 'microsoft';

	properties: INodeProperties[] = [
		{
			displayName: 'Grant Type',
			name: 'grantType',
			type: 'hidden',
			default: 'clientCredentials',
		},
		{
			displayName: 'Tenant ID',
			name: 'tenantId',
			type: 'string',
			default: '',
			required: true,
			description:
				'Your Entra (Azure AD) directory (tenant) ID. App-only tokens are always issued against a specific tenant — `common` is not allowed for client_credentials.',
		},
		{
			displayName: 'Access Token URL',
			name: 'accessTokenUrl',
			type: 'string',
			default: '=https://login.microsoftonline.com/{{$self["tenantId"]}}/oauth2/v2.0/token',
		},
		{
			displayName: 'Scope',
			name: 'scope',
			type: 'hidden',
			default: 'https://graph.microsoft.com/.default',
		},
		{
			displayName: 'Authentication',
			name: 'authentication',
			type: 'hidden',
			default: 'body',
		},
		{
			displayName: 'Microsoft Graph API Base URL',
			name: 'graphApiBaseUrl',
			type: 'options',
			options: [
				{ name: 'Global (https://graph.microsoft.com)', value: 'https://graph.microsoft.com' },
				{ name: 'US Government (https://graph.microsoft.us)', value: 'https://graph.microsoft.us' },
				{
					name: 'US Government DOD (https://dod-graph.microsoft.us)',
					value: 'https://dod-graph.microsoft.us',
				},
				{
					name: 'China (https://microsoftgraph.chinacloudapi.cn)',
					value: 'https://microsoftgraph.chinacloudapi.cn',
				},
			],
			default: 'https://graph.microsoft.com',
			description: 'Select the endpoint for your Microsoft cloud environment.',
		},
	];
}
