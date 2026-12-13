import { NodeOperationError, type ISupplyDataFunctions } from 'n8n-workflow';
import { OperationalError } from '@n8n/errors';

import { getApimConfig, getApimRouting } from './apim';
import { requireFoundryEndpoint } from './requireFoundryEndpoint';
import { normalizeEndpoint } from '../../../../utils/normalizeEndpoint';
import type { ApimCredentialFields, AzureOpenAIApiKeyModelConfig } from '../types';

/**
 * Handles API Key authentication setup for Azure OpenAI
 */
export async function setupApiKeyAuthentication(
	this: ISupplyDataFunctions,
	credentialName: string,
): Promise<AzureOpenAIApiKeyModelConfig> {
	try {
		// Get Azure OpenAI Config (Endpoint, Version, etc.)
		const configCredentials = await this.getCredentials<
			{
				apiKey?: string;
				resourceName?: string;
				apiVersion?: string;
				endpoint?: string;
				endpointType?: 'classic' | 'foundry';
				foundryEndpoint?: string;
			} & ApimCredentialFields
		>(credentialName);

		if (!configCredentials.apiKey) {
			throw new NodeOperationError(
				this.getNode(),
				'API Key is missing in the selected Microsoft Foundry (API Key) credential. Please configure the API Key or choose Entra ID authentication.',
			);
		}

		this.logger.info('Using API Key authentication for Azure OpenAI.');

		const apim = getApimConfig(this.getNode(), configCredentials);
		if (apim) {
			this.logger.debug(`APIM endpoint configured: ${apim.basePath}`);
			const isFoundry = configCredentials.endpointType === 'foundry';
			// The gateway replaces the resource host only; a classic route still needs ?api-version=.
			const apiVersion = isFoundry ? '' : (configCredentials.apiVersion ?? '');
			if (!isFoundry && !apiVersion.trim()) {
				throw new NodeOperationError(
					this.getNode(),
					'API Version is required for a classic Azure OpenAI credential.',
				);
			}
			return {
				azureOpenAIApiKey: configCredentials.apiKey,
				azureOpenAIApiVersion: apiVersion,
				...getApimRouting(apim, configCredentials.endpointType),
				apim,
			};
		}

		if (configCredentials.endpointType === 'foundry') {
			const foundryEndpoint = requireFoundryEndpoint(
				this.getNode(),
				configCredentials.foundryEndpoint,
			);
			return {
				azureOpenAIApiKey: configCredentials.apiKey,
				azureOpenAIApiInstanceName: '',
				azureOpenAIApiVersion: '',
				azureOpenAIEndpoint: foundryEndpoint,
				azureFoundryBaseURL: foundryEndpoint,
			};
		}

		if (!configCredentials.resourceName?.trim() || !configCredentials.apiVersion?.trim()) {
			throw new NodeOperationError(
				this.getNode(),
				'Resource Name and API Version are required for a classic Azure OpenAI credential.',
			);
		}

		return {
			azureOpenAIApiKey: configCredentials.apiKey,
			azureOpenAIApiInstanceName: configCredentials.resourceName,
			azureOpenAIApiVersion: configCredentials.apiVersion,
			azureOpenAIEndpoint: normalizeEndpoint(configCredentials.endpoint),
		};
	} catch (error) {
		if (error instanceof OperationalError) {
			throw error;
		}

		this.logger.error(`Error setting up API Key authentication: ${error.message}`, error);

		throw new NodeOperationError(this.getNode(), 'Failed to retrieve API Key', error);
	}
}
