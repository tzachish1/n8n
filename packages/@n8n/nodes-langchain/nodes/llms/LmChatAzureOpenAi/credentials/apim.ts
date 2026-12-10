import { NodeOperationError, type INode } from 'n8n-workflow';

import { normalizeEndpoint } from '../../../../utils/normalizeEndpoint';
import type { ApimConfig, ApimCredentialFields, ApimEntry } from '../types';

/**
 * Each client sets these from the credential's authentication. Some SDKs apply default headers
 * after their auth headers, so a gateway header with one of these names would replace the key or
 * token. They are ignored rather than rejected, so a saved credential that has one keeps working.
 */
const AUTH_HEADER_NAMES = new Set(['authorization', 'api-key', 'x-api-key']);

/** Foundry's OpenAI-compatible path. It follows the gateway as it follows the resource host. */
const FOUNDRY_OPENAI_PATH = '/openai/v1';

/** Hosts that may use plain HTTP. Every other gateway must use HTTPS. */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];
type FetchFn = (input: FetchInput, init?: FetchInit) => Promise<Response>;

function toRecord(
	entries: ApimEntry[] | undefined,
	skip: (name: string) => boolean = () => false,
): Record<string, string> {
	const record: Record<string, string> = {};
	for (const { name, value } of entries ?? []) {
		const key = name?.trim();
		if (!key || !value || skip(key)) continue;
		record[key] = value;
	}
	return record;
}

function parseUrl(value: string): URL | undefined {
	try {
		return new URL(value);
	} catch {
		return undefined;
	}
}

function isAllowedGatewayUrl({ protocol, hostname }: URL): boolean {
	return protocol === 'https:' || (protocol === 'http:' && LOOPBACK_HOSTNAMES.has(hostname));
}

/** The gateway URL a user may have entered with Foundry's `/openai/v1` path already on it. */
function gatewayRoot(basePath: string): string {
	return basePath.endsWith(FOUNDRY_OPENAI_PATH)
		? basePath.slice(0, -FOUNDRY_OPENAI_PATH.length)
		: basePath;
}

/**
 * Reads the API Management settings from a credential. Returns `undefined` when the credential
 * does not route through a gateway.
 */
export function getApimConfig(
	node: INode,
	credential: ApimCredentialFields,
): ApimConfig | undefined {
	if (!credential.useApim) return undefined;

	const basePath = normalizeEndpoint(credential.apimBasePath);
	if (!basePath) {
		throw new NodeOperationError(node, 'APIM Endpoint is missing in the selected credential', {
			description: 'Enter the API Management gateway URL, or turn off Use APIM.',
		});
	}
	const url = parseUrl(basePath);
	if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
		throw new NodeOperationError(node, 'APIM Endpoint in the selected credential is not a URL', {
			description: 'Enter the gateway URL, e.g. https://my-apim.azure-api.net',
		});
	}
	if (!isAllowedGatewayUrl(url)) {
		throw new NodeOperationError(node, 'APIM Endpoint in the selected credential must use HTTPS', {
			description: 'Enter an https:// gateway URL. Plain http:// is only accepted for localhost.',
		});
	}

	return {
		basePath,
		queryParams: toRecord(credential.apimQueryParams?.params),
		headers: toRecord(credential.apimHeaders?.headers, (name) =>
			AUTH_HEADER_NAMES.has(name.toLowerCase()),
		),
	};
}

/** The OpenAI-compatible base URL of a Foundry resource behind the gateway. */
export function getApimFoundryBaseURL(apim: ApimConfig): string {
	return `${gatewayRoot(apim.basePath)}${FOUNDRY_OPENAI_PATH}`;
}

/** Where Claude deployments answer behind the gateway; the SDK appends /v1/messages. */
export function getApimAnthropicURL(apim: ApimConfig): string {
	return `${gatewayRoot(apim.basePath)}/anthropic`;
}

/**
 * The model config fields that point a client at the gateway instead of the resource. The
 * instance name is an empty string, not undefined, so LangChain neither builds a resource URL
 * from it nor reads one from AZURE_OPENAI_API_INSTANCE_NAME.
 */
export function getApimRouting(
	apim: ApimConfig,
	endpointType: 'classic' | 'foundry' | undefined,
): {
	azureOpenAIApiInstanceName: string;
	azureOpenAIEndpoint: string;
	azureFoundryBaseURL?: string;
} {
	if (endpointType === 'foundry') {
		const foundryBaseURL = getApimFoundryBaseURL(apim);
		return {
			azureOpenAIApiInstanceName: '',
			azureOpenAIEndpoint: foundryBaseURL,
			azureFoundryBaseURL: foundryBaseURL,
		};
	}
	return { azureOpenAIApiInstanceName: '', azureOpenAIEndpoint: apim.basePath };
}

/**
 * Sets the gateway headers on every request. The headers are applied in the fetch layer, not
 * through client options, so the values stay out of the model's serialized constructor fields.
 */
export function withApimHeaders(fetchImpl: FetchFn, apim: ApimConfig | undefined): FetchFn {
	const entries = Object.entries(apim?.headers ?? {});
	if (entries.length === 0) return fetchImpl;

	return async (input, init) => {
		const headers = new Headers(
			init?.headers ?? (input instanceof Request ? input.headers : undefined),
		);
		for (const [name, value] of entries) headers.set(name, value);
		return await fetchImpl(input, { ...init, headers });
	};
}

function withQueryParams(url: string, params: Array<[string, string]>): string {
	const parsed = new URL(url);
	for (const [name, value] of params) {
		// The SDK sets parameters such as api-version itself. Those keep their value.
		if (!parsed.searchParams.has(name)) parsed.searchParams.set(name, value);
	}
	return parsed.toString();
}

/**
 * Adds the gateway query parameters to every request URL. The parameters are applied in the
 * fetch layer, not through client options, so the values stay out of the model's serialized
 * constructor fields.
 */
export function withApimQuery(fetchImpl: FetchFn, apim: ApimConfig | undefined): FetchFn {
	const params = Object.entries(apim?.queryParams ?? {});
	if (params.length === 0) return fetchImpl;

	return async (input, init) => {
		if (input instanceof Request) {
			return await fetchImpl(new Request(withQueryParams(input.url, params), input), init);
		}
		const url = input instanceof URL ? input.href : input;
		return await fetchImpl(withQueryParams(url, params), init);
	};
}
