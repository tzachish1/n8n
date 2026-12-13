import { proxyFetch } from '@n8n/ai-utilities';
import { getAzureFoundryOrigin, listAzureOpenAiModels } from '@n8n/ai-utilities/model-discovery';
import type { ILoadOptionsFunctions, INode, INodeListSearchResult } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import { N8nOAuth2TokenCredential } from '../credentials/N8nOAuth2TokenCredential';
import { requireFoundryEndpoint } from '../credentials/requireFoundryEndpoint';
import { AuthenticationType, AZURE_AI_FOUNDRY_AUDIENCE } from '../types';
import type { AzureEntraCognitiveServicesOAuth2ApiCredential } from '../types';

interface AzureResourceCredential {
	endpointType?: 'classic' | 'foundry';
	foundryEndpoint?: string;
	project?: string;
	useApim?: boolean;
	approvedModels?: string;
}

/**
 * A credential with Approved Models answers from that list, so Classic and API Management
 * credentials get a dropdown with no deployments API to call. Commas and newlines both separate.
 */
function listApprovedModels(
	credential: AzureResourceCredential,
	filter?: string,
): INodeListSearchResult | undefined {
	const models = [
		...new Set(
			(credential.approvedModels ?? '')
				.split(/[,\n]/)
				.map((model) => model.trim())
				.filter(Boolean),
		),
	];
	if (models.length === 0) return undefined;

	const term = filter?.toLowerCase();
	return {
		results: models
			.filter((model) => !term || model.toLowerCase().includes(term))
			.sort((a, b) => a.localeCompare(b))
			.map((model) => ({ name: model, value: model })),
	};
}

/**
 * The deployments-list endpoint only exists on the Foundry data plane. A
 * Classic (kind: OpenAI) resource has no `services.ai.azure.com` host at all
 * (confirmed against a live resource: DNS fails), and its deployments are
 * only reachable through the ARM control plane, which this call doesn't use.
 */
function resolveFoundryBaseURL(node: INode, foundryEndpoint?: string): string {
	return getAzureFoundryOrigin(requireFoundryEndpoint(node, foundryEndpoint));
}

// The dropdown shows only the message, so it also says how to fix the problem.
function classicCredentialError(node: INode): NodeOperationError {
	return new NodeOperationError(
		node,
		"Only a Microsoft Foundry credential can list deployments. Select By ID and enter the deployment name, set the credential's Endpoint Type to Microsoft Foundry, or add the deployments to the credential's Approved Models.",
	);
}

// The deployments API is on the resource itself, which a gateway credential does not address.
function apimCredentialError(node: INode): NodeOperationError {
	return new NodeOperationError(
		node,
		"Deployments cannot be listed through API Management. Add them to the credential's Approved Models, or select By ID and enter the deployment name.",
	);
}

// Without this, the list call reports `Project "" was not found`.
function missingProjectError(node: INode): NodeOperationError {
	return new NodeOperationError(
		node,
		'Enter the Project in the node or in the credential to list its deployments. Or select By ID and enter the deployment name.',
	);
}

export async function searchModels(
	this: ILoadOptionsFunctions,
	filter?: string,
): Promise<INodeListSearchResult> {
	const authenticationMethod = this.getNodeParameter(
		'authentication',
		AuthenticationType.ApiKey,
	) as AuthenticationType;
	// The node's own Project overrides the credential's, so existing workflows keep their value.
	const nodeProject = this.getNodeParameter('project', '') as string;
	const egressFilter = this.helpers.getSecureEgressFilter();

	let baseURL: string;
	let headers: Record<string, string>;
	let project: string;

	if (authenticationMethod === AuthenticationType.ApiKey) {
		const credential = await this.getCredentials<AzureResourceCredential & { apiKey: string }>(
			'azureOpenAiApi',
		);
		const approved = listApprovedModels(credential, filter);
		if (approved) return approved;
		if (credential.useApim) throw apimCredentialError(this.getNode());
		if (credential.endpointType !== 'foundry') {
			throw classicCredentialError(this.getNode());
		}
		baseURL = resolveFoundryBaseURL(this.getNode(), credential.foundryEndpoint);
		project = nodeProject || credential.project || '';
		if (!project) throw missingProjectError(this.getNode());
		headers = { 'api-key': credential.apiKey };
	} else {
		const credential = await this.getCredentials<AzureEntraCognitiveServicesOAuth2ApiCredential>(
			'azureEntraCognitiveServicesOAuth2Api',
		);
		// Checked before any token request, so a listed credential never calls Entra here.
		const approved = listApprovedModels(credential, filter);
		if (approved) return approved;
		if (credential.useApim) throw apimCredentialError(this.getNode());
		if (credential.endpointType !== 'foundry') {
			throw classicCredentialError(this.getNode());
		}
		baseURL = resolveFoundryBaseURL(this.getNode(), credential.foundryEndpoint);
		project = nodeProject || credential.project || '';
		// Checked before the token request, so an empty Project does not cost a call to Entra.
		if (!project) throw missingProjectError(this.getNode());
		// Mints a token for the Foundry audience, which this call needs.
		const token = await new N8nOAuth2TokenCredential(
			this.getNode(),
			credential,
			AZURE_AI_FOUNDRY_AUDIENCE,
			egressFilter,
		).getToken();
		if (!token) {
			throw new NodeOperationError(this.getNode(), 'Failed to retrieve access token');
		}
		headers = { Authorization: `Bearer ${token.token}` };
	}

	const models = await listAzureOpenAiModels({
		baseURL,
		project,
		headers,
		fetch: async (input, init) => await proxyFetch({ input, init, egressFilter }),
	});

	return {
		results: models
			.filter((model) => !filter || model.id.toLowerCase().includes(filter.toLowerCase()))
			.map((model) => ({ name: model.name, value: model.id })),
	};
}
