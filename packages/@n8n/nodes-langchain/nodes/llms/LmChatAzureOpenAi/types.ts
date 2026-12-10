import type { OAuth2CredentialData } from '@n8n/client-oauth2';
/**
 * Common interfaces for Azure OpenAI configuration
 */

/**
 * Basic Azure OpenAI API configuration options
 */
export interface AzureOpenAIConfig {
	apiVersion: string;
	resourceName: string;
	endpoint?: string;
}

/**
 * Configuration for API Key authentication
 */
export interface AzureOpenAIApiKeyConfig extends AzureOpenAIConfig {
	apiKey: string;
}

/**
 * Azure OpenAI node options
 */
export interface AzureOpenAIOptions {
	frequencyPenalty?: number;
	maxTokens?: number;
	maxRetries?: number;
	timeout?: number;
	presencePenalty?: number;
	temperature?: number;
	topP?: number;
	responseFormat?: 'text' | 'json_object';
	extraBody?: string;
}

/**
 * Base model configuration that can be passed to AzureChatOpenAI constructor
 */
export interface AzureOpenAIBaseModelConfig {
	azureOpenAIApiInstanceName: string;
	azureOpenAIApiVersion: string;
	azureOpenAIEndpoint?: string;
	/**
	 * Full OpenAI-compatible base URL for Microsoft Foundry
	 * (`*.services.ai.azure.com/openai/v1`). When set, the node uses ChatOpenAI
	 * against this URL instead of AzureChatOpenAI's deployment-based path.
	 */
	azureFoundryBaseURL?: string;
	/**
	 * Set when the credential routes through Azure API Management. Not a LangChain option:
	 * the node takes it off before building a client, since it carries credential secrets.
	 */
	apim?: ApimConfig;
}

/** A name/value row of the APIM query parameter and header collections. */
export interface ApimEntry {
	name?: string;
	value?: string;
}

/**
 * The API Management fields both Microsoft Foundry credentials carry. Saved credentials hold
 * these exact names and shapes.
 */
export interface ApimCredentialFields {
	useApim?: boolean;
	apimBasePath?: string;
	apimQueryParams?: { params?: ApimEntry[] };
	apimHeaders?: { headers?: ApimEntry[] };
}

/** API Management routing resolved from a credential with `useApim` on. */
export interface ApimConfig {
	/** Gateway URL that stands in for the Azure resource host, without a trailing slash. */
	basePath: string;
	queryParams: Record<string, string>;
	headers: Record<string, string>;
}

/** What `N8nOAuth2TokenCredential.getDeploymentDetails` reads from an Entra ID credential. */
export interface AzureDeploymentDetails {
	apiVersion: string;
	endpoint?: string;
	resourceName: string;
	endpointType?: 'classic' | 'foundry';
	foundryEndpoint?: string;
	apim?: ApimConfig;
}

/**
 * API Key model configuration that can be passed to AzureChatOpenAI constructor
 */
export interface AzureOpenAIApiKeyModelConfig extends AzureOpenAIBaseModelConfig {
	azureOpenAIApiKey: string;
	azureADTokenProvider?: undefined;
}

/**
 * OAuth2 model configuration that can be passed to AzureChatOpenAI constructor
 */
export interface AzureOpenAIOAuth2ModelConfig extends AzureOpenAIBaseModelConfig {
	azureOpenAIApiKey?: undefined;
	azureADTokenProvider: () => Promise<string>;
}

/** Audience for the node's inference requests. */
export const AZURE_OPENAI_INFERENCE_AUDIENCE = 'https://cognitiveservices.azure.com';

/**
 * The audience in the form `getBearerTokenProvider` takes. It is only required by that API:
 * `N8nOAuth2TokenCredential` ignores the scopes it is handed and asks for the audience as the
 * `resource` body parameter, which is what the v1.0 token endpoint reads.
 */
export const AZURE_OPENAI_INFERENCE_SCOPE = `${AZURE_OPENAI_INFERENCE_AUDIENCE}/.default`;

// Shared with the Agents deployments listing.
export { AZURE_AI_FOUNDRY_AUDIENCE } from '@n8n/ai-utilities/model-discovery';

/**
 * Authentication types supported by Azure OpenAI node
 */
export const enum AuthenticationType {
	ApiKey = 'azureOpenAiApi',
	EntraOAuth2 = 'azureEntraCognitiveServicesOAuth2Api',
}

/**
 * Error types for Azure OpenAI node
 */
export const enum AzureOpenAIErrorType {
	AuthenticationError = 'AuthenticationError',
	ConfigurationError = 'ConfigurationError',
	APIError = 'APIError',
	UnknownError = 'UnknownError',
}

/**
 * OAuth2 credential type used by Azure OpenAI node
 */
type TokenData = OAuth2CredentialData['oauthTokenData'] & {
	expires_on: number;
	ext_expires_on: number;
};
export type AzureEntraCognitiveServicesOAuth2ApiCredential = OAuth2CredentialData &
	ApimCredentialFields & {
		customScopes: boolean;
		authentication: string;
		apiVersion?: string;
		endpoint?: string;
		resourceName?: string;
		endpointType?: 'classic' | 'foundry';
		foundryEndpoint?: string;
		project?: string;
		tenantId: string;
		oauthTokenData?: TokenData;
		/** Comma- or newline-separated deployment names offered by the deployment list. */
		approvedModels?: string;
	};
