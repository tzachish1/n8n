import { Logger } from '@n8n/backend-common';
import { OutboundHttp, type HttpRequestClient } from '@n8n/backend-network';
import { EventService } from '@n8n/backend-services';
import { GlobalConfig } from '@n8n/config';
import { Time } from '@n8n/constants';
import { Service } from '@n8n/di';
import { InternalServerError } from '@n8n/errors';
import { z } from 'zod';

const OBO_REQUEST_TIMEOUT = 10 * Time.seconds.toMilliseconds;
const DEFAULT_GRAPH_SCOPE = 'https://graph.microsoft.com/.default';

const OboTokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().optional(),
	expires_in: z.coerce.number().optional(),
});

const OboErrorResponseSchema = z.object({
	error: z.string().optional(),
	error_description: z.string().optional(),
});

export type GraphTokenExchangeRequest = {
	/**
	 * The n8n user the exchange runs for, when it is known. Only used in logs and audit
	 * events. A failed exchange emits `oidc-graph-token-skipped` only when it is set.
	 */
	userId?: string;
	/** The IdP subject of the token. Only used in logs. */
	subject?: string;
	/** Client id of the n8n app registration. */
	clientId: string;
	clientSecret: string;
	/** Access token whose audience is the n8n app registration, used as the OBO assertion. */
	userAccessToken: string;
	/**
	 * Deferred so discovery only runs when an exchange actually happens. Returning
	 * `undefined` or throwing both count as a failed exchange.
	 */
	resolveTokenEndpoint: () => Promise<string | undefined>;
};

export type GraphTokenExchangeResponse = {
	access_token: string;
	refresh_token?: string;
	expires_in?: number;
};

/**
 * Exchanges a user's n8n-audience access token for a Microsoft Graph token with the
 * On-Behalf-Of grant. Entra issues one access-token audience per authorization
 * request, so once the OIDC login targets n8n's own API the captured token cannot
 * call Graph directly.
 *
 * Shared by the OIDC login seed and the webhook lazy seed, so OBO failure handling
 * lives in one place: every failure emits `oidc-graph-token-skipped`, then either
 * returns `null` (`graphSeedFailOpen`, the default) or throws.
 *
 * @see https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-on-behalf-of-flow
 */
@Service()
export class GraphTokenExchanger {
	private readonly http: HttpRequestClient;

	constructor(
		private readonly globalConfig: GlobalConfig,
		private readonly eventService: EventService,
		private readonly logger: Logger,
		outboundHttp: OutboundHttp,
	) {
		this.http = outboundHttp.requests({
			// The token endpoint comes from the admin-configured discovery document, which
			// may point at an internal IdP. The OIDC login reaches it with the same policy.
			useDefaultSsrfPolicy: 'unsafe',
			timeout: OBO_REQUEST_TIMEOUT,
		});
	}

	async exchange(request: GraphTokenExchangeRequest): Promise<GraphTokenExchangeResponse | null> {
		const { clientId, clientSecret, userAccessToken, resolveTokenEndpoint } = request;
		const ids = { userId: request.userId, subject: request.subject };

		let tokenEndpoint: string | undefined;
		try {
			tokenEndpoint = await resolveTokenEndpoint();
		} catch (error) {
			return this.failExchange(
				ids,
				'failed to read token_endpoint from discovery',
				{ errorMessage: error instanceof Error ? error.message : String(error) },
				error instanceof Error ? error : new InternalServerError('OIDC discovery failed'),
			);
		}

		if (!tokenEndpoint) {
			return this.failExchange(
				ids,
				'IdP discovery is missing token_endpoint',
				{},
				new InternalServerError('IdP discovery is missing token_endpoint'),
			);
		}

		const graphScope = this.globalConfig.sso.oidc.graphScopes.trim() || DEFAULT_GRAPH_SCOPE;

		let response;
		try {
			response = await this.http.request({
				url: tokenEndpoint,
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
					client_id: clientId,
					client_secret: clientSecret,
					assertion: userAccessToken,
					// Without `offline_access` Entra issues no refresh token, so the seeded
					// credential could not renew itself.
					scope: `${graphScope} offline_access`,
					requested_token_use: 'on_behalf_of',
				}),
				json: true,
				returnFullResponse: true,
				ignoreHttpStatusErrors: true,
			});
		} catch (error) {
			return this.failExchange(
				ids,
				'network error during exchange',
				{ errorMessage: error instanceof Error ? error.message : String(error) },
				error instanceof Error ? error : new InternalServerError('OBO exchange failed'),
			);
		}

		if (response.statusCode < 200 || response.statusCode >= 300) {
			// Only the IdP's error code and description are logged, never the request.
			const parsed = OboErrorResponseSchema.safeParse(response.body);
			const idpError = parsed.success ? parsed.data : undefined;
			return this.failExchange(
				ids,
				'IdP rejected exchange',
				{
					status: response.statusCode,
					idpError: idpError?.error,
					idpErrorDescription: idpError?.error_description,
				},
				new InternalServerError(`OBO exchange failed: ${idpError?.error ?? response.statusCode}`),
			);
		}

		const tokens = OboTokenResponseSchema.safeParse(response.body);
		if (!tokens.success) {
			return this.failExchange(
				ids,
				'response missing access_token',
				{},
				new InternalServerError('OBO response missing access_token'),
			);
		}

		const { access_token, refresh_token, expires_in } = tokens.data;
		return { access_token, refresh_token, expires_in };
	}

	/** Audits a failed exchange, then returns `null` when failing open or throws `error`. */
	private failExchange(
		ids: { userId?: string; subject?: string },
		reason: string,
		logContext: Record<string, unknown>,
		error: Error,
	): null {
		this.logger.error(`OIDC Graph OBO: ${reason}`, { ...ids, ...logContext });
		if (ids.userId !== undefined) {
			this.eventService.emit('oidc-graph-token-skipped', {
				userId: ids.userId,
				reason: 'obo_exchange_failed',
			});
		}
		if (!this.globalConfig.sso.oidc.graphSeedFailOpen) throw error;
		return null;
	}
}
