import type { TokenCredential, AccessToken } from '@azure/identity';
import type { ClientOAuth2TokenData } from '@n8n/client-oauth2';
import { ClientOAuth2 } from '@n8n/client-oauth2';
import type { INode, NodeEgressFilter } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { getApimConfig } from './apim';
import { requireTenantId } from './requireTenantId';
import {
	AZURE_OPENAI_INFERENCE_AUDIENCE,
	type AzureDeploymentDetails,
	type AzureEntraCognitiveServicesOAuth2ApiCredential,
} from '../types';

/** OpenID Connect scopes name no resource, so they never select the token audience. */
const OIDC_SCOPES = new Set(['openid', 'offline_access', 'profile', 'email']);

/**
 * Entra reports seconds; `AccessToken.expiresOnTimestamp` is epoch milliseconds. An unreadable
 * expiry reads as already expired.
 *
 * `expires_on` is named here because `ClientOAuth2TokenData` does not declare it. It is an extra
 * the v1.0 endpoint sends, and it would otherwise only compile through the index signature.
 */
function expiresOnTimestamp(data: ClientOAuth2TokenData & { expires_on?: string }): number {
	const expiresIn = Number(data.expires_in);
	if (Number.isFinite(expiresIn) && expiresIn > 0) return Date.now() + expiresIn * 1000;

	const expiresOn = Number(data.expires_on);
	if (Number.isFinite(expiresOn) && expiresOn > 0) return expiresOn * 1000;

	return Date.now();
}

/**
 * The v2.0 endpoint (`/oauth2/v2.0/token`) reads the audience from `scope` and rejects
 * `resource`; v1.0 reads `resource`. The credential pins the v1.0 URL, but an admin overwrite
 * can point it at v2.0.
 */
function isV2TokenEndpoint(accessTokenUrl: string | undefined): boolean {
	return accessTokenUrl?.includes('/v2.0/') ?? false;
}

/**
 * Adapts n8n's credential retrieval into the TokenCredential interface expected by @azure/identity
 */
export class N8nOAuth2TokenCredential implements TokenCredential {
	constructor(
		private node: INode,
		private credential: AzureEntraCognitiveServicesOAuth2ApiCredential,
		private audience: string = AZURE_OPENAI_INFERENCE_AUDIENCE,
		private egressFilter?: NodeEgressFilter,
	) {}

	/**
	 * With API Management, custom scopes can name the audience of the inference token, for a
	 * gateway that validates tokens issued to its own app registration. Any other audience, such
	 * as the Foundry one the deployments listing needs, is never replaced.
	 */
	private customAudience(): string | undefined {
		if (this.audience !== AZURE_OPENAI_INFERENCE_AUDIENCE) return undefined;
		if (!this.credential.useApim || !this.credential.customScopes) return undefined;

		const scope = this.credential.scope
			?.split(' ')
			.find((entry) => entry && !OIDC_SCOPES.has(entry.toLowerCase()));
		return scope?.replace(/\/\.default$/, '') || undefined;
	}

	/**
	 * The `scopes` argument of `TokenCredential` is deliberately not taken. The audience comes
	 * from the constructor (or the credential's custom scopes), and is sent as `resource` to the
	 * v1.0 endpoint or as `<audience>/.default` to the v2.0 one.
	 */
	async getToken(): Promise<AccessToken | null> {
		// Outside the try: a misconfigured tenant is not a token-endpoint failure and should not
		// be reported as one.
		requireTenantId(this.node, this.credential.tenantId);

		const customAudience = this.customAudience();
		const audienceRequest = isV2TokenEndpoint(this.credential.accessTokenUrl)
			? { scopes: [`${(customAudience ?? this.audience).replace(/\/+$/, '')}/.default`] }
			: {
					scopes: this.credential.scope?.split(' '),
					additionalBodyProperties: { resource: customAudience ?? `${this.audience}/` },
				};

		try {
			const oAuthClient = new ClientOAuth2({
				clientId: this.credential.clientId,
				clientSecret: this.credential.clientSecret,
				accessTokenUri: this.credential.accessTokenUrl,
				authentication: this.credential.authentication,
				authorizationUri: this.credential.authUrl,
				...audienceRequest,
				// Applies the egress policy inside the client, so a stored accessTokenUrl cannot
				// send the client secret somewhere the node is not allowed to reach.
				ssrfBridge: this.egressFilter,
			});

			const token = await oAuthClient.credentials.getToken();
			return {
				token: token.data.access_token,
				expiresOnTimestamp: expiresOnTimestamp(token.data),
			};
		} catch (error) {
			throw new NodeOperationError(this.node, 'Failed to retrieve OAuth2 access token', error);
		}
	}

	/**
	 * With API Management on, `apim` carries the gateway. The resource fields are hidden in that
	 * mode, so they come back empty rather than as a placeholder host.
	 */
	async getDeploymentDetails(): Promise<AzureDeploymentDetails> {
		const apim = getApimConfig(this.node, this.credential);
		const apimDetails = apim ? { apim } : {};

		if (this.credential.endpointType === 'foundry') {
			return {
				apiVersion: this.credential.apiVersion ?? '',
				endpoint: this.credential.foundryEndpoint,
				resourceName: this.credential.resourceName ?? '',
				endpointType: 'foundry',
				foundryEndpoint: this.credential.foundryEndpoint,
				...apimDetails,
			};
		}
		return {
			apiVersion: this.credential.apiVersion ?? '',
			endpoint: this.credential.endpoint,
			resourceName: this.credential.resourceName ?? '',
			...apimDetails,
		};
	}
}
