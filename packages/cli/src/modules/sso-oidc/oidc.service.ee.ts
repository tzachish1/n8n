import { OidcConfigDto } from '@n8n/api-types';
import { Logger } from '@n8n/backend-common';
import { OutboundHttp } from '@n8n/backend-network';
import { GlobalConfig } from '@n8n/config';
import {
	AuthIdentity,
	AuthIdentityRepository,
	type CredentialsEntity,
	CredentialsRepository,
	isPerson,
	isValidEmail,
	GLOBAL_MEMBER_ROLE,
	type Person,
	PersonRepository,
	SettingsRepository,
	UserRepository,
	WorkflowRepository,
} from '@n8n/db';
import { OnPubSubEvent } from '@n8n/decorators';
import { Container, Service } from '@n8n/di';
import { isRecord } from '@n8n/utils/is-record';
import { randomUUID } from 'crypto';
import { Cipher, InstanceSettings } from 'n8n-core';
import { jsonParse, type IDataObject } from 'n8n-workflow';
import type * as openidClientTypes from 'openid-client';
import { inspect } from 'util';

import { BadRequestError, ForbiddenError, UserError } from '@n8n/errors';
import { DynamicCredentialResolverRepository } from '@/modules/dynamic-credentials.ee/database/repositories/credential-resolver.repository';
import { buildOidcClaimsContext } from '@/modules/provisioning.ee/claims-context.builder';
import { ProvisioningService } from '@/modules/provisioning.ee/provisioning.service.ee';
import { OauthService } from '@/oauth/oauth.service';
import { EventService, JwtService, UrlService } from '@n8n/backend-services';
import {
	assertAuthenticationMethodCanBeEnabled,
	emitSsoLoginDisabled,
	getCurrentAuthenticationMethod,
	isOidcCurrentAuthenticationMethod,
	reloadAuthenticationMethod,
	setCurrentAuthenticationMethod,
} from '@/sso.ee/sso-helpers';

import {
	GRAPH_DELEGATED_CREDENTIAL_TYPES,
	OIDC_CLIENT_SECRET_REDACTED_VALUE,
	OIDC_ID_TOKEN_PURPOSE,
	OIDC_PREFERENCES_DB_KEY,
	OIDC_SEED_SOURCE,
} from './constants';
import { GraphTokenExchanger } from './services/graph-token-exchanger.service';

const DEFAULT_OIDC_CONFIG: OidcConfigDto = {
	clientId: '',
	clientSecret: '',
	discoveryEndpoint: '',
	loginEnabled: false,
	prompt: 'select_account',
	authenticationContextClassReference: [],
	additionalScopes: '',
	rpInitiatedLogoutEnabled: false,
};

type OidcRuntimeConfig = Pick<
	OidcConfigDto,
	| 'clientId'
	| 'clientSecret'
	| 'loginEnabled'
	| 'prompt'
	| 'authenticationContextClassReference'
	| 'additionalScopes'
	| 'emailVerifiedRequired'
	| 'rpInitiatedLogoutEnabled'
> & {
	discoveryEndpoint: URL;
};

const DEFAULT_OIDC_RUNTIME_CONFIG: OidcRuntimeConfig = {
	...DEFAULT_OIDC_CONFIG,
	discoveryEndpoint: new URL('http://n8n.io/not-set'),
};

/**
 * Serialises arbitrary error causes for logging. `util.inspect` is circular-ref
 * safe, so values like `fetch` `Response` objects carried on `oauth4webapi`
 * errors get fully rendered instead of swallowed by `JSON.stringify`.
 * `breakLength: 120` keeps individual log lines within typical shipper limits.
 */
function safeStringify(value: unknown): string {
	try {
		return inspect(value, { depth: 3, breakLength: 120 });
	} catch {
		try {
			return Object.prototype.toString.call(value);
		} catch {
			return '[unserializable]';
		}
	}
}

/** Shape of a claim for diagnostic logs, e.g. `array[2]`, so claim values never reach the log. */
function describeClaimType(value: unknown): string {
	if (value === undefined) return 'undefined';
	return Array.isArray(value) ? `array[${value.length}]` : typeof value;
}

function isMissing(value: unknown): value is null | undefined {
	return value === undefined || value === null;
}

type SeedCandidate = { credential: CredentialsEntity; resolverId: string };

type ResolvedDirectProvisioningClaims = {
	instanceRole: unknown;
	projectRoleMapping: unknown;
	accessTokenClaimsConsulted: boolean;
};

type CachedJwks = { uri: string; jwks: import('jose').JSONWebKeySet; fetchedAt: number };

const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

@Service()
export class OidcService {
	private oidcConfig: OidcRuntimeConfig = DEFAULT_OIDC_RUNTIME_CONFIG;

	// eslint-disable-next-line @typescript-eslint/consistent-type-imports
	private openidClient: typeof import('openid-client');

	private jwksCache: CachedJwks | null = null;

	constructor(
		private readonly settingsRepository: SettingsRepository,
		private readonly authIdentityRepository: AuthIdentityRepository,
		private readonly urlService: UrlService,
		private readonly globalConfig: GlobalConfig,
		private readonly userRepository: UserRepository,
		private readonly cipher: Cipher,
		private readonly logger: Logger,
		private readonly jwtService: JwtService,
		private readonly instanceSettings: InstanceSettings,
		private readonly provisioningService: ProvisioningService,
		private readonly outboundHttp: OutboundHttp,
		private readonly personRepository: PersonRepository,
		// Graph credential seeding. Kept after the upstream parameters so upstream
		// reordering does not shift them; only used when seeding is enabled.
		private readonly oauthService: OauthService,
		private readonly credentialsRepository: CredentialsRepository,
		private readonly eventService: EventService,
		private readonly resolverRepository: DynamicCredentialResolverRepository,
		private readonly workflowRepository: WorkflowRepository,
		private readonly graphTokenExchanger: GraphTokenExchanger,
	) {}

	async init() {
		this.oidcConfig = await this.loadConfig(true);
		this.logger.debug(`OIDC login is ${this.oidcConfig.loginEnabled ? 'enabled' : 'disabled'}.`);
		await this.setOidcLoginEnabled(this.oidcConfig.loginEnabled);
		if (this.oidcConfig.loginEnabled) {
			await this.loadOpenIdClient();
		}
	}

	/**
	 * Read-only initialization for execution-capable processes (e.g. queue workers)
	 * that need OIDC client settings for lazy credential seeding without modifying
	 * the shared authentication method setting.
	 */
	async initForSeeder() {
		this.oidcConfig = await this.loadConfig(true);
		if (this.oidcConfig.loginEnabled) {
			await this.loadOpenIdClient();
		}
	}

	private async loadOpenIdClient() {
		if (!this.openidClient) {
			this.openidClient = await import('openid-client');
		}
	}

	getCallbackUrl(): string {
		return `${this.urlService.getInstanceBaseUrl()}/${this.globalConfig.endpoints.rest}/sso/oidc/callback`;
	}

	getRedactedConfig(): OidcConfigDto {
		return {
			...this.oidcConfig,
			discoveryEndpoint: this.oidcConfig.discoveryEndpoint.toString(),
			clientSecret: OIDC_CLIENT_SECRET_REDACTED_VALUE,
		};
	}

	/**
	 * The signed state also carries the in-app destination the user asked for
	 * before the login, so the callback can send them there instead of `/`.
	 */
	generateState(testMode = false, redirectUrl?: string) {
		const state = `n8n_state:${randomUUID()}`;
		const payload: Record<string, unknown> = { state };
		if (testMode) {
			payload.testMode = true;
		}
		if (redirectUrl && redirectUrl !== '/') {
			payload.redirectUrl = redirectUrl;
		}
		return {
			signed: this.jwtService.sign('oidcState', payload, { expiresIn: '15m' }),
			plaintext: state,
		};
	}

	verifyState(signedState: string): { state: string; testMode?: boolean; redirectUrl?: string } {
		let state: string;
		let testMode: boolean | undefined;
		let redirectUrl: unknown;
		try {
			const decodedState = this.jwtService.verify('oidcState', signedState);
			state = decodedState?.state;
			testMode = decodedState?.testMode;
			redirectUrl = decodedState?.redirectUrl;
		} catch (error) {
			this.logger.error('Failed to verify state', { error });
			throw new BadRequestError('Invalid state');
		}

		if (typeof state !== 'string') {
			this.logger.error('Provided state has an invalid format');
			throw new BadRequestError('Invalid state');
		}

		const splitState = state.split(':');

		if (splitState.length !== 2 || splitState[0] !== 'n8n_state') {
			this.logger.error('Provided state is missing the well-known prefix');
			throw new BadRequestError('Invalid state');
		}

		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				splitState[1],
			)
		) {
			this.logger.error('Provided state is not formatted correctly');
			throw new BadRequestError('Invalid state');
		}
		return {
			state,
			testMode,
			...(typeof redirectUrl === 'string' && { redirectUrl }),
		};
	}

	generateNonce() {
		const nonce = `n8n_nonce:${randomUUID()}`;
		return {
			signed: this.jwtService.sign('oidcNonce', { nonce }, { expiresIn: '15m' }),
			plaintext: nonce,
		};
	}

	verifyNonce(signedNonce: string) {
		let nonce: string;
		try {
			const decodedNonce = this.jwtService.verify('oidcNonce', signedNonce);
			nonce = decodedNonce?.nonce;
		} catch (error) {
			this.logger.error('Failed to verify nonce', { error });
			throw new BadRequestError('Invalid nonce');
		}

		if (typeof nonce !== 'string') {
			this.logger.error('Provided nonce has an invalid format');
			throw new BadRequestError('Invalid nonce');
		}

		const splitNonce = nonce.split(':');

		if (splitNonce.length !== 2 || splitNonce[0] !== 'n8n_nonce') {
			this.logger.error('Provided nonce is missing the well-known prefix');
			throw new BadRequestError('Invalid nonce');
		}

		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				splitNonce[1],
			)
		) {
			this.logger.error('Provided nonce is not formatted correctly');
			throw new BadRequestError('Invalid nonce');
		}
		return nonce;
	}

	/** Whether users can sign in with OIDC now. */
	isLoginEnabled(): boolean {
		return this.oidcConfig.loginEnabled && isOidcCurrentAuthenticationMethod();
	}

	assertOidcLoginEnabled(): void {
		if (!this.isLoginEnabled()) {
			throw new ForbiddenError('OIDC login is not enabled');
		}
	}

	async generateLoginUrl(
		redirectUrl?: string,
	): Promise<{ url: URL; state: string; nonce: string }> {
		this.assertOidcLoginEnabled();
		await this.loadOpenIdClient();
		const configuration = await this.getOidcConfiguration();

		const state = this.generateState(false, redirectUrl);
		const nonce = this.generateNonce();

		const prompt = this.oidcConfig.prompt;
		const authenticationContextClassReference = this.oidcConfig.authenticationContextClassReference;

		const provisioningConfig = await this.provisioningService.getConfig();
		const provisioningEnabled =
			provisioningConfig.scopesProvisionInstanceRole ||
			provisioningConfig.scopesProvisionProjectRoles;

		// Include the custom n8n scope if provisioning is enabled
		const baseScope = provisioningEnabled
			? `openid email profile ${provisioningConfig.scopesName}`
			: 'openid email profile';

		const additionalScopes = this.oidcConfig.additionalScopes.trim();
		const scope = additionalScopes ? `${baseScope} ${additionalScopes}` : baseScope;

		const authorizationURL = this.openidClient.buildAuthorizationUrl(configuration, {
			redirect_uri: this.getCallbackUrl(),
			response_type: 'code',
			scope,
			prompt,
			state: state.plaintext,
			nonce: nonce.plaintext,
			...(authenticationContextClassReference.length > 0 && {
				acr_values: authenticationContextClassReference.join(' '),
			}),
		});

		return { url: authorizationURL, state: state.signed, nonce: nonce.signed };
	}

	/**
	 * Completes the authorization code flow and resolves the n8n user. Also
	 * returns the raw ID token so the controller can persist it for OIDC
	 * RP-Initiated Logout (`id_token_hint`).
	 */
	async loginUser(
		callbackUrl: URL,
		storedState: string,
		storedNonce: string,
	): Promise<{ user: Person; idToken?: string }> {
		this.assertOidcLoginEnabled();
		await this.loadOpenIdClient();
		const configuration = await this.getOidcConfiguration();

		const { state: expectedState } = this.verifyState(storedState);
		const expectedNonce = this.verifyNonce(storedNonce);

		let tokens;
		try {
			tokens = await this.openidClient.authorizationCodeGrant(configuration, callbackUrl, {
				expectedState,
				expectedNonce,
			});
		} catch (error) {
			this.logTokenExchangeError(error);
			throw new BadRequestError('Invalid authorization code');
		}

		let claims;
		try {
			claims = tokens.claims();
		} catch (error) {
			this.logger.error('Failed to extract claims from tokens', { error });
			throw new BadRequestError('Invalid token');
		}

		if (!claims) {
			throw new ForbiddenError('No claims found in the OIDC token');
		}

		// Claim keys and value types only (never values), to triage IdPs that
		// intermittently omit role claims from the ID token.
		this.logger.debug('OIDC token claims fingerprint (loginUser)', {
			availableClaimKeys: Object.keys(claims),
			rolesClaimType: describeClaimType(claims.roles),
			groupsClaimType: describeClaimType(claims.groups),
			hasAccessToken: typeof tokens.access_token === 'string',
			accessTokenIsJwt:
				typeof tokens.access_token === 'string' && tokens.access_token.split('.').length === 3,
		});

		let userInfo;
		try {
			userInfo = configuration.serverMetadata().userinfo_endpoint
				? await this.openidClient.fetchUserInfo(configuration, tokens.access_token, claims.sub)
				: claims;
		} catch (error) {
			userInfo = this.userInfoFromIdTokenClaims(claims, error);
		}

		if (!userInfo.email) {
			throw new BadRequestError('An email is required');
		}

		if (typeof userInfo.email !== 'string' || !isValidEmail(userInfo.email)) {
			throw new BadRequestError('Invalid email format');
		}
		const email = userInfo.email;

		const resolvedDirectClaims = await this.resolveDirectProvisioningClaims(
			claims,
			tokens.access_token,
			configuration,
		);

		await this.assertProvisioningLoginAllowed(claims, userInfo, resolvedDirectClaims.instanceRole);

		const openidUser = await this.authIdentityRepository.findOne({
			where: { providerId: claims.sub, providerType: 'oidc' },
			relations: {
				user: {
					role: true,
				},
			},
		});

		if (openidUser) {
			if (!isPerson(openidUser.user)) {
				throw new ForbiddenError('A service account cannot log in with OIDC');
			}

			await this.applySsoProvisioning(openidUser.user, claims, userInfo, resolvedDirectClaims);
			await this.autoSeedGraphCredentials(openidUser.user, tokens);

			return { user: openidUser.user, idToken: tokens.id_token };
		}

		const foundPerson = await this.personRepository.findByEmailWithAuthIdentities(email);

		if (foundPerson) {
			// Linking to an existing account uses the email as the key, so only do it
			// when the IdP says the email is verified.
			this.assertEmailVerified(userInfo.email_verified);

			this.logger.debug(
				`OIDC login: User with email ${userInfo.email} already exists, linking OIDC identity.`,
			);
			// If the user already exists, we just add the OIDC identity to the user
			const id = this.authIdentityRepository.create({
				providerId: claims.sub,
				providerType: 'oidc',
				userId: foundPerson.id,
			});

			await this.authIdentityRepository.save(id);
			await this.applySsoProvisioning(foundPerson, claims, userInfo, resolvedDirectClaims);
			await this.autoSeedGraphCredentials(foundPerson, tokens);

			return { user: foundPerson, idToken: tokens.id_token };
		}

		const user = await this.userRepository.manager.transaction(async (trx) => {
			const { user: newUser } = await this.personRepository.createPersonWithProject(
				{
					firstName: typeof userInfo.given_name === 'string' ? userInfo.given_name : undefined,
					lastName: typeof userInfo.family_name === 'string' ? userInfo.family_name : undefined,
					email,
					authIdentities: [],
					role: GLOBAL_MEMBER_ROLE,
					password: 'no password set',
				},
				trx,
			);

			await trx.save(
				trx.create(AuthIdentity, {
					providerId: claims.sub,
					providerType: 'oidc',
					userId: newUser.id,
				}),
			);

			return newUser;
		});

		await this.applySsoProvisioning(user, claims, userInfo, resolvedDirectClaims);
		await this.autoSeedGraphCredentials(user, tokens);

		return { user, idToken: tokens.id_token };
	}

	/**
	 * Encrypts the OIDC ID token with the instance encryption key so it can
	 * be stored in an httpOnly cookie without exposing its claims.
	 */
	async encryptIdToken(idToken: string): Promise<string> {
		return await this.cipher.encryptV2({ purpose: OIDC_ID_TOKEN_PURPOSE, idToken });
	}

	/**
	 * Decrypts a previously stored OIDC ID token. Returns `undefined` when
	 * the value cannot be decrypted (e.g. tampered cookie or rotated
	 * encryption key) or was not created by {@link encryptIdToken}, in which
	 * case sign-out degrades to a local logout.
	 */
	async decryptIdToken(encryptedIdToken: string): Promise<string | undefined> {
		try {
			const stored = jsonParse<unknown>(await this.cipher.decryptV2(encryptedIdToken), {
				fallbackValue: null,
			});
			if (
				isRecord(stored) &&
				stored.purpose === OIDC_ID_TOKEN_PURPOSE &&
				typeof stored.idToken === 'string' &&
				stored.idToken !== ''
			) {
				return stored.idToken;
			}
			this.logger.warn('The stored OIDC ID token has an unexpected format');
			return undefined;
		} catch (error) {
			this.logger.warn('Failed to decrypt the stored OIDC ID token', {
				cause: safeStringify(error),
			});
			return undefined;
		}
	}

	/**
	 * Builds the OIDC RP-Initiated Logout URL from the provider's discovered
	 * metadata, including the `id_token_hint` required by the specification.
	 * Returns `undefined` when the provider does not advertise an
	 * `end_session_endpoint`, in which case sign-out is local to n8n only.
	 */
	async generateEndSessionUrl(idToken: string): Promise<URL | undefined> {
		// RP-Initiated Logout is opt-in: when disabled, sign-out stays local to n8n.
		if (!this.oidcConfig.rpInitiatedLogoutEnabled) {
			return undefined;
		}

		await this.loadOpenIdClient();
		const configuration = await this.getOidcConfiguration();

		if (!configuration.serverMetadata().end_session_endpoint) {
			this.logger.debug(
				'The OIDC provider does not advertise an end_session_endpoint, skipping RP-initiated logout',
			);
			return undefined;
		}

		return this.openidClient.buildEndSessionUrl(configuration, {
			id_token_hint: idToken,
			post_logout_redirect_uri: `${this.urlService.getInstanceBaseUrl()}/signin`,
		});
	}

	/**
	 * Whether an email claim may be used to link an existing account. By default only
	 * an explicit `false` is rejected; `emailVerifiedRequired` also rejects an absent claim.
	 */
	isEmailVerifiedForLinking(emailVerified: unknown): boolean {
		const isVerified = emailVerified === true || emailVerified === 'true';
		const isExplicitlyUnverified = emailVerified === false || emailVerified === 'false';

		return !isExplicitlyUnverified && (!this.oidcConfig.emailVerifiedRequired || isVerified);
	}

	private assertEmailVerified(emailVerified: unknown): void {
		if (!this.isEmailVerifiedForLinking(emailVerified)) {
			throw new BadRequestError('Email address is not verified by the identity provider');
		}
	}

	async generateTestLoginUrl(): Promise<{ url: URL; state: string; nonce: string }> {
		await this.loadOpenIdClient();
		const config = await this.loadConfig(true);

		const configuration = await this.createProxyAwareConfiguration(
			config.discoveryEndpoint,
			config.clientId,
			config.clientSecret,
		);

		const state = this.generateState(true);
		const nonce = this.generateNonce();

		const provisioningConfig = await this.provisioningService.getConfig();
		const provisioningEnabled =
			provisioningConfig.scopesProvisionInstanceRole ||
			provisioningConfig.scopesProvisionProjectRoles;

		const baseScope = provisioningEnabled
			? `openid email profile ${provisioningConfig.scopesName}`
			: 'openid email profile';

		const additionalScopes = config.additionalScopes.trim();
		const scope = additionalScopes ? `${baseScope} ${additionalScopes}` : baseScope;

		const authorizationURL = this.openidClient.buildAuthorizationUrl(configuration, {
			redirect_uri: this.getCallbackUrl(),
			response_type: 'code',
			scope,
			prompt: config.prompt,
			state: state.plaintext,
			nonce: nonce.plaintext,
			...(config.authenticationContextClassReference.length > 0 && {
				acr_values: config.authenticationContextClassReference.join(' '),
			}),
		});

		return { url: authorizationURL, state: state.signed, nonce: nonce.signed };
	}

	async processTestCallback(
		callbackUrl: URL,
		storedState: string,
		storedNonce: string,
	): Promise<{ claims: Record<string, unknown>; userInfo: Record<string, unknown> }> {
		await this.loadOpenIdClient();
		const config = await this.loadConfig(true);

		const configuration = await this.createProxyAwareConfiguration(
			config.discoveryEndpoint,
			config.clientId,
			config.clientSecret,
		);

		const { state: expectedState } = this.verifyState(storedState);
		const expectedNonce = this.verifyNonce(storedNonce);

		let tokens;
		try {
			tokens = await this.openidClient.authorizationCodeGrant(configuration, callbackUrl, {
				expectedState,
				expectedNonce,
			});
		} catch (error) {
			this.logTokenExchangeError(error);
			throw new BadRequestError('Invalid authorization code');
		}

		let claims;
		try {
			claims = tokens.claims();
		} catch (error) {
			this.logger.error('Failed to extract claims from tokens', { error });
			throw new BadRequestError('Invalid token');
		}

		if (!claims) {
			throw new ForbiddenError('No claims found in the OIDC token');
		}

		let userInfo;
		try {
			userInfo = configuration.serverMetadata().userinfo_endpoint
				? await this.openidClient.fetchUserInfo(configuration, tokens.access_token, claims.sub)
				: claims;
		} catch (error) {
			// Same fallback as `loginUser`, so Test Connection matches the real sign-in result.
			userInfo = this.userInfoFromIdTokenClaims(claims, error);
		}

		return {
			claims: { ...claims },
			userInfo: { ...userInfo },
		};
	}

	/**
	 * Uses the ID token claims as user info when the userinfo request fails.
	 *
	 * Entra's userinfo endpoint is Microsoft Graph, which rejects the access token
	 * issued for the n8n API scope that direct-claim provisioning requests. That
	 * token must stay api-audienced (it is the on-behalf-of assertion for Graph
	 * credential seeding), and the ID token already carries the identity claims,
	 * so the login proceeds through the same checks as when no userinfo endpoint
	 * is advertised. Throws when there is no email claim to fall back on.
	 */
	private userInfoFromIdTokenClaims(
		claims: openidClientTypes.IDToken,
		cause: unknown,
	): openidClientTypes.IDToken {
		if (typeof claims.email !== 'string' || claims.email.trim() === '') {
			this.logger.error('Failed to fetch user info and no email claim to fall back on', {
				cause: safeStringify(cause),
			});
			throw new BadRequestError('Invalid token');
		}

		this.logger.warn('Userinfo request failed, falling back to ID token claims', {
			cause: safeStringify(cause),
		});
		return claims;
	}

	/**
	 * Logs a token-exchange failure with structured oauth2 fields.
	 * Uses a type guard rather than `as`-cast so TypeScript narrows the shape
	 * safely; reads fields defensively for any non-object thrown value.
	 * `cause` is omitted because oauth4webapi's ResponseBodyError stores the
	 * parsed {error, error_description} JSON as its `.cause`, which would
	 * duplicate the top-level `oauthError`/`oauthErrorDescription` fields.
	 */
	private logTokenExchangeError(error: unknown): void {
		const isOAuthError = (e: unknown): e is Record<string, unknown> =>
			typeof e === 'object' && e !== null;
		const e = isOAuthError(error) ? error : {};
		this.logger.error('Failed to exchange authorization code for tokens', {
			oauthError: typeof e.error === 'string' ? e.error : undefined,
			oauthErrorDescription:
				typeof e.error_description === 'string' ? e.error_description : undefined,
			code: typeof e.code === 'string' ? e.code : undefined,
			message: error instanceof Error ? error.message : safeStringify(error),
		});
	}

	private async resolveDirectProvisioningClaims(
		claims: Record<string, unknown>,
		accessToken: string | undefined,
		configuration: openidClientTypes.Configuration,
	): Promise<ResolvedDirectProvisioningClaims> {
		const provisioningConfig = await this.provisioningService.getConfig();
		let projectRoleMapping = claims[provisioningConfig.scopesProjectsRolesClaimName];
		let instanceRole = this.resolveInstanceRoleClaim(
			claims,
			provisioningConfig.scopesInstanceRoleClaimName,
		);

		// Azure Entra v1 tokens can omit role claims from the ID token while the
		// access token carries them. Verify signature, issuer, and audience against
		// the IdP JWKS before trusting access token claims.
		const accessTokenClaims =
			(isMissing(instanceRole) || isMissing(projectRoleMapping)) && accessToken
				? await this.verifyAccessTokenClaims(accessToken, configuration)
				: undefined;

		if (accessTokenClaims) {
			if (isMissing(instanceRole)) {
				const fromAccessToken = this.resolveInstanceRoleClaim(
					accessTokenClaims,
					provisioningConfig.scopesInstanceRoleClaimName,
				);
				if (!isMissing(fromAccessToken)) {
					this.logger.warn(
						'OIDC provisioning: instance role claim was missing from ID token; ' +
							'using verified access token claims. ' +
							'This usually means the App Registration is on Azure Entra v1 tokens ' +
							'(`requestedAccessTokenVersion: null`); set it to 2 or add the role claim ' +
							'as an Optional Claim for ID tokens to silence this fallback.',
					);
					instanceRole = fromAccessToken;
				}
			}
			if (isMissing(projectRoleMapping)) {
				const fromAccessToken = accessTokenClaims[provisioningConfig.scopesProjectsRolesClaimName];
				if (!isMissing(fromAccessToken)) {
					this.logger.warn(
						'OIDC provisioning: project role claim was missing from ID token; ' +
							'using verified access token claims.',
					);
					projectRoleMapping = fromAccessToken;
				}
			}
		}

		return {
			instanceRole,
			projectRoleMapping,
			accessTokenClaimsConsulted: accessTokenClaims !== undefined,
		};
	}

	private async applySsoProvisioning(
		person: Person,
		claims: Record<string, unknown>,
		userInfo: Record<string, unknown>,
		resolvedDirectClaims: ResolvedDirectProvisioningClaims,
	) {
		if (await this.provisioningService.isExpressionMappingEnabled()) {
			const context = buildOidcClaimsContext(claims, userInfo);
			await this.provisioningService.provisionExpressionMappedRolesForUser(person, context);
			return;
		}

		const provisioningConfig = await this.provisioningService.getConfig();
		const { instanceRole, projectRoleMapping, accessTokenClaimsConsulted } = resolvedDirectClaims;

		// Lets operators check that the configured claim names match what the IdP
		// sends. Keys only, never claim values.
		this.logger.info('OIDC provisioning lookup', {
			userId: person.id,
			userEmail: person.email,
			provisionInstanceRole: provisioningConfig.scopesProvisionInstanceRole,
			provisionProjectRoles: provisioningConfig.scopesProvisionProjectRoles,
			instanceRoleClaimName: provisioningConfig.scopesInstanceRoleClaimName,
			projectsRolesClaimName: provisioningConfig.scopesProjectsRolesClaimName,
			instanceRoleClaimPresent: !isMissing(instanceRole),
			projectsRolesClaimPresent: !isMissing(projectRoleMapping),
			availableClaimKeys: Object.keys(claims),
			availableUserInfoKeys: Object.keys(userInfo),
			accessTokenClaimsConsulted,
		});

		// Called even when the claim is missing so the configured default condition applies
		await this.provisioningService.provisionInstanceRoleForUser(person, instanceRole);
		if (projectRoleMapping) {
			await this.provisioningService.provisionProjectRolesForUser(person.id, projectRoleMapping);
		}
	}

	/**
	 * Reads the instance role from the configured claim only. When the configured
	 * claim is missing but a common IdP role claim key exists, logs a diagnostic
	 * hint without using that unmapped claim for authorization.
	 */
	private resolveInstanceRoleClaim(
		claims: Record<string, unknown>,
		configuredClaimName: string,
	): unknown {
		const configured = claims[configuredClaimName];
		if (!isMissing(configured)) return configured;

		const diagnosticClaimNames = ['roles', 'appRoles', 'app_roles', 'groups'];
		for (const candidateName of diagnosticClaimNames) {
			if (candidateName === configuredClaimName) continue;
			if (isMissing(claims[candidateName])) continue;

			this.logger.warn(
				'OIDC provisioning: configured instance role claim was missing, but another candidate claim key was present. ' +
					'Set N8N_SSO_SCOPES_INSTANCE_ROLE_CLAIM_NAME if you intend to use that claim.',
				{ configuredClaimName, candidateClaimFound: candidateName },
			);
			break;
		}

		return undefined;
	}

	/**
	 * Verifies a compact-JWS access token against the IdP's discovered JWKS,
	 * issuer, and this OIDC client's audience before reading any claims.
	 * Returns `undefined` for opaque, malformed, or untrusted tokens.
	 */
	private async verifyAccessTokenClaims(
		token: string,
		configuration: openidClientTypes.Configuration,
	): Promise<Record<string, unknown> | undefined> {
		if (token.split('.').length !== 3) return undefined;

		const metadata = configuration.serverMetadata();
		const jwksUri = metadata.jwks_uri;
		const issuer = metadata.issuer;
		const clientId = this.oidcConfig.clientId;
		if (!jwksUri || !issuer || !clientId) return undefined;

		try {
			const { createLocalJWKSet, jwtVerify } = await import('jose');
			const verify = async (jwks: import('jose').JSONWebKeySet) =>
				(
					await jwtVerify(token, createLocalJWKSet(jwks), {
						issuer,
						audience: [clientId, `api://${clientId}`],
					})
				).payload;

			const jwks = await this.fetchJwks(jwksUri);
			let payload: unknown;
			try {
				payload = await verify(jwks);
			} catch (error) {
				if (
					typeof error !== 'object' ||
					error === null ||
					!('code' in error) ||
					error.code !== 'ERR_JWKS_NO_MATCHING_KEY'
				) {
					throw error;
				}
				const refreshed = await this.refreshJwks(jwksUri);
				if (!refreshed) throw error;
				payload = await verify(refreshed);
			}
			return isRecord(payload) ? payload : undefined;
		} catch (error) {
			this.logger.debug('OIDC: access token verification failed; skipping access token claims', {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	private jwksRefreshInFlight?: { uri: string; promise: Promise<import('jose').JSONWebKeySet> };
	private lastJwksRefreshAt = 0;

	private async fetchJwks(
		jwksUri: string,
		forceRefresh = false,
	): Promise<import('jose').JSONWebKeySet> {
		const now = Date.now();
		if (
			!forceRefresh &&
			this.jwksCache &&
			this.jwksCache.uri === jwksUri &&
			now - this.jwksCache.fetchedAt < JWKS_CACHE_TTL_MS
		) {
			return this.jwksCache.jwks;
		}

		if (this.jwksRefreshInFlight?.uri === jwksUri) {
			return await this.jwksRefreshInFlight.promise;
		}

		const fetchPromise = (async () => {
			const customFetch = this.outboundHttp.transport().asCustomFetch();
			const response = await customFetch(jwksUri);
			if (!response.ok) {
				throw new Error(`Failed to fetch JWKS (${response.status})`);
			}
			const jwks = (await response.json()) as import('jose').JSONWebKeySet;
			this.jwksCache = { uri: jwksUri, jwks, fetchedAt: Date.now() };
			return jwks;
		})();

		this.jwksRefreshInFlight = { uri: jwksUri, promise: fetchPromise };
		try {
			return await fetchPromise;
		} finally {
			if (this.jwksRefreshInFlight?.promise === fetchPromise) {
				this.jwksRefreshInFlight = undefined;
			}
		}
	}

	private async refreshJwks(jwksUri: string): Promise<import('jose').JSONWebKeySet | undefined> {
		const now = Date.now();
		if (this.jwksCache?.uri === jwksUri && now - this.lastJwksRefreshAt < 10_000) {
			return undefined;
		}
		this.lastJwksRefreshAt = now;
		return await this.fetchJwks(jwksUri, true);
	}

	/**
	 * Denies the login (before any account is created or session issued) when
	 * role mapping resolves to Block access.
	 */
	private async assertProvisioningLoginAllowed(
		claims: Record<string, unknown>,
		userInfo: Record<string, unknown>,
		resolvedInstanceRoleClaim: unknown,
	) {
		await this.provisioningService.assertSsoLoginAllowed(
			buildOidcClaimsContext(claims, userInfo),
			resolvedInstanceRoleClaim,
		);
	}

	/**
	 * Applies the role-mapping login gate to access token claims outside an
	 * interactive login, so seeding never provisions or acts for a denied user.
	 */
	async assertClaimsAllowedToSignIn(claims: Record<string, unknown>): Promise<void> {
		const provisioningConfig = await this.provisioningService.getConfig();
		const instanceRoleClaim = this.resolveInstanceRoleClaim(
			claims,
			provisioningConfig.scopesInstanceRoleClaimName,
		);
		await this.assertProvisioningLoginAllowed(claims, claims, instanceRoleClaim);
	}

	/**
	 * After an OIDC login, exchanges the user's access token for a Graph token
	 * (On-Behalf-Of) and stores it in every resolvable credential bound to a
	 * resolver that opted in to OIDC seeding, via the same path as the
	 * `/credentials/:id/seed` endpoint.
	 *
	 * Inert unless `graphAutoSeedEnabled`. Per-credential failures are isolated
	 * and, with `graphSeedFailOpen` (the default), never block the login.
	 */
	private async autoSeedGraphCredentials(
		user: Person,
		tokens: { access_token?: string },
	): Promise<void> {
		const { graphAutoSeedEnabled, graphSeedFailOpen } = this.globalConfig.sso.oidc;
		if (!graphAutoSeedEnabled) return;

		const resolverIds = await this.findOptedInResolverIds();
		if (resolverIds.length === 0) {
			this.eventService.emit('oidc-graph-token-skipped', {
				userId: user.id,
				reason: 'no_resolvers_configured',
			});
			return;
		}

		// The OBO assertion must be the n8n-audience access token, which the IdP only
		// issues when the login requests an API scope for the n8n app.
		const userAccessToken = tokens.access_token;
		if (!userAccessToken) {
			this.logger.warn(
				'OIDC Graph auto-seed: the IdP returned no access token to use as the OBO assertion. ' +
					'Request an API scope for the n8n app so the login returns one.',
				{ userId: user.id },
			);
			this.eventService.emit('oidc-graph-token-skipped', {
				userId: user.id,
				reason: 'no_user_access_token',
			});
			return;
		}

		const { clientId, clientSecret } = this.getLazySeedRuntimeConfig();
		const graphTokens = await this.graphTokenExchanger.exchange({
			userId: user.id,
			clientId,
			clientSecret,
			userAccessToken,
			resolveTokenEndpoint: async () =>
				(await this.getOidcConfiguration()).serverMetadata().token_endpoint,
		});
		// The exchanger has already audited the failure and applied `graphSeedFailOpen`.
		if (!graphTokens) return;

		if (!graphTokens.refresh_token) {
			this.logger.warn(
				'OIDC Graph auto-seed: the OBO response contained no refresh token. ' +
					'Grant the `offline_access` permission to the n8n app registration.',
				{ userId: user.id },
			);
			this.eventService.emit('oidc-graph-token-skipped', {
				userId: user.id,
				reason: 'no_refresh_token',
			});
			return;
		}

		let candidates: SeedCandidate[];
		try {
			candidates = await this.resolveSeedCandidates(resolverIds);
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.logger.error('OIDC Graph auto-seed: failed to load candidate credentials', {
				userId: user.id,
				resolverIds,
				errorMessage,
			});
			this.eventService.emit('oidc-graph-token-seed-failed', {
				userId: user.id,
				resolverId: resolverIds.join(','),
				errorMessage,
			});
			if (!graphSeedFailOpen) throw error;
			return;
		}

		if (candidates.length === 0) {
			this.logger.debug('OIDC Graph auto-seed: no resolvable credentials to seed', {
				userId: user.id,
				resolverIds,
			});
			return;
		}

		const oauthTokenData: IDataObject = {
			access_token: graphTokens.access_token,
			refresh_token: graphTokens.refresh_token,
			token_type: 'Bearer',
			expires_in: graphTokens.expires_in ?? 3599,
		};
		const getResolverValidation = this.memoizeResolverValidation();

		for (const { credential, resolverId } of candidates) {
			try {
				const compatibility = await this.checkGraphSeedCompatibility(credential, clientId);
				if (!compatibility.compatible) {
					this.logger.warn('OIDC Graph auto-seed: skipping incompatible credential', {
						userId: user.id,
						credentialId: credential.id,
						credentialType: credential.type,
						resolverId,
						reason: compatibility.reason,
					});
					this.eventService.emit('oidc-graph-token-skipped', {
						userId: user.id,
						reason: compatibility.reason,
					});
					continue;
				}

				// The identity is what the resolver validates, not what the credential
				// stores. A JWT-claim resolver verifies it against the n8n app's audience,
				// which the Graph token lacks; the other methods accept the Graph token.
				const identity =
					(await getResolverValidation(resolverId)) === 'oauth2-jwt-claim'
						? userAccessToken
						: graphTokens.access_token;

				await this.oauthService.saveDynamicCredential(
					credential,
					{ oauthTokenData },
					identity,
					resolverId,
					{ source: 'oidc-self-seed', enrolledAt: Date.now(), userId: user.id },
				);

				this.eventService.emit('oidc-graph-token-captured', {
					userId: user.id,
					resolverId,
					credentialId: credential.id,
					credentialType: credential.type,
				});
				this.logger.info('OIDC Graph auto-seed: credential populated for user', {
					userId: user.id,
					credentialId: credential.id,
					resolverId,
				});
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error);
				this.logger.warn('OIDC Graph auto-seed: failed to seed credential', {
					userId: user.id,
					credentialId: credential.id,
					resolverId,
					errorMessage,
				});
				this.eventService.emit('oidc-graph-token-seed-failed', {
					userId: user.id,
					resolverId,
					credentialId: credential.id,
					errorMessage,
				});
				if (!graphSeedFailOpen) throw error;
			}
		}
	}

	/** IDs of resolvers that opted in to OIDC seeding, for the lazy-seed provider. */
	async getOptedInResolverIds(): Promise<Set<string>> {
		return new Set(await this.findOptedInResolverIds());
	}

	getLazySeedRuntimeConfig(): { clientId: string; clientSecret: string } {
		return { clientId: this.oidcConfig.clientId, clientSecret: this.oidcConfig.clientSecret };
	}

	/**
	 * Verifies that `credential` accepts delegated Microsoft Graph OAuth2 tokens
	 * and that its configured OAuth client can redeem refresh tokens issued to
	 * `oidcClientId`. Prevents overwriting non-Graph credentials or storing
	 * refresh tokens that will fail on renewal due to a client mismatch.
	 */
	async checkGraphSeedCompatibility(
		credential: CredentialsEntity,
		oidcClientId: string,
	): Promise<
		| { compatible: true }
		| { compatible: false; reason: 'incompatible_credential_type' | 'client_id_mismatch' }
	> {
		if (!GRAPH_DELEGATED_CREDENTIAL_TYPES.has(credential.type)) {
			return { compatible: false, reason: 'incompatible_credential_type' };
		}

		if (credential.data && oidcClientId) {
			try {
				const decrypted = jsonParse<unknown>(await this.cipher.decryptV2(credential.data), {
					fallbackValue: null,
				});
				if (!isRecord(decrypted)) {
					return { compatible: false, reason: 'client_id_mismatch' };
				}
				const targetClientId =
					typeof decrypted.clientId === 'string' ? decrypted.clientId.trim() : '';
				if (targetClientId && targetClientId !== oidcClientId) {
					return { compatible: false, reason: 'client_id_mismatch' };
				}
			} catch {
				return { compatible: false, reason: 'client_id_mismatch' };
			}
		}

		return { compatible: true };
	}

	/** The IdP token endpoint, or `undefined` when discovery fails. */
	async getLazySeedTokenEndpoint(): Promise<string | undefined> {
		try {
			return (await this.getOidcConfiguration()).serverMetadata().token_endpoint;
		} catch (error) {
			this.logger.warn('OIDC lazy-seed: failed to resolve the token endpoint', {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/** The issuer that inbound bearer tokens must carry, or `undefined` when discovery fails. */
	async getLazySeedExpectedIssuer(): Promise<string | undefined> {
		try {
			return (await this.getOidcConfiguration()).serverMetadata().issuer;
		} catch (error) {
			this.logger.warn('OIDC lazy-seed: failed to resolve the expected issuer', {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/** A failing query counts as no opted-in resolvers, so it never blocks a login. */
	private async findOptedInResolverIds(): Promise<string[]> {
		try {
			return await this.resolverRepository.findIdsByOidcSeedSource(OIDC_SEED_SOURCE);
		} catch (error) {
			this.logger.warn('OIDC Graph seeding: failed to query opted-in resolvers', {
				error: error instanceof Error ? error.message : String(error),
			});
			return [];
		}
	}

	/**
	 * Credentials to seed, each with the resolver to store it under. A credential's
	 * own resolver takes precedence over its workflow's, as it does at resolution time.
	 */
	private async resolveSeedCandidates(resolverIds: string[]): Promise<SeedCandidate[]> {
		const candidates: SeedCandidate[] = [];

		const bound = await this.credentialsRepository.findResolvableByResolverIds(resolverIds);
		for (const credential of bound) {
			if (credential.resolverId) candidates.push({ credential, resolverId: credential.resolverId });
		}

		const workflowBindings = await this.findWorkflowResolverBindings(resolverIds);
		const unbound = await this.credentialsRepository.findResolvableByIds([
			...workflowBindings.keys(),
		]);
		for (const credential of unbound) {
			if (credential.resolverId) continue;
			const boundResolverIds = workflowBindings.get(credential.id);
			if (!boundResolverIds) continue;
			for (const resolverId of boundResolverIds) {
				candidates.push({ credential, resolverId });
			}
		}

		return candidates;
	}

	/** Maps each credential used in a workflow bound to one of `resolverIds` to all matching resolvers. */
	private async findWorkflowResolverBindings(
		resolverIds: string[],
	): Promise<Map<string, Set<string>>> {
		const bindings = new Map<string, Set<string>>();
		try {
			for (const resolverId of resolverIds) {
				const bound = await this.workflowRepository.findByCredentialResolverId(resolverId);
				const workflowIds = bound.map(({ id }) => id);
				const workflows = await this.workflowRepository.findByIds(workflowIds, {
					fields: ['nodes'],
					relations: ['activeVersion'],
				});
				for (const { nodes, activeVersion } of workflows) {
					for (const node of [...(nodes ?? []), ...(activeVersion?.nodes ?? [])]) {
						for (const { id } of Object.values(node.credentials ?? {})) {
							if (!id) continue;
							let resolvers = bindings.get(id);
							if (!resolvers) {
								resolvers = new Set<string>();
								bindings.set(id, resolvers);
							}
							resolvers.add(resolverId);
						}
					}
				}
			}
		} catch (error) {
			this.logger.warn(
				'OIDC Graph auto-seed: failed to load workflow resolver bindings; seeding credential-level bindings only',
				{ error: error instanceof Error ? error.message : String(error) },
			);
		}
		return bindings;
	}

	/** Reads each resolver's validation method at most once per login. */
	private memoizeResolverValidation(): (resolverId: string) => Promise<string | undefined> {
		const cache = new Map<string, Promise<string | undefined>>();
		return async (resolverId) => {
			let validation = cache.get(resolverId);
			if (!validation) {
				validation = this.readResolverValidation(resolverId);
				cache.set(resolverId, validation);
			}
			return await validation;
		};
	}

	private async readResolverValidation(resolverId: string): Promise<string | undefined> {
		try {
			const resolver = await this.resolverRepository.findOneBy({ id: resolverId });
			if (!resolver) return undefined;
			const config = jsonParse<unknown>(await this.cipher.decryptV2(resolver.config));
			return isRecord(config) && typeof config.validation === 'string'
				? config.validation
				: undefined;
		} catch (error) {
			this.logger.warn(
				'OIDC Graph auto-seed: failed to read resolver config; using the Graph token as identity',
				{ resolverId, error: error instanceof Error ? error.message : String(error) },
			);
			return undefined;
		}
	}

	private async broadcastReloadOIDCConfigurationCommand(): Promise<void> {
		if (this.instanceSettings.isMultiMain || this.globalConfig.executions.mode === 'queue') {
			const { Publisher } = await import('@n8n/backend-services');
			await Container.get(Publisher).publishCommand({ command: 'reload-oidc-config' });
		}
	}

	private isReloading = false;
	private reloadPending = false;

	@OnPubSubEvent('reload-oidc-config')
	async reload(): Promise<void> {
		if (this.isReloading) {
			this.reloadPending = true;
			return;
		}
		this.isReloading = true;
		try {
			do {
				this.reloadPending = false;
				try {
					this.logger.debug('OIDC configuration changed, starting to load it from the database');
					const configFromDB = await this.loadConfigurationFromDatabase(true);
					if (configFromDB) {
						this.oidcConfig = configFromDB;
						this.cachedOidcConfiguration = undefined;
					} else {
						this.logger.warn('OIDC configuration not found in database, ignoring reload message');
					}
					await reloadAuthenticationMethod();

					const isOidcLoginEnabled = isOidcCurrentAuthenticationMethod();

					this.logger.debug(`OIDC login is now ${isOidcLoginEnabled ? 'enabled' : 'disabled'}.`);

					Container.get(GlobalConfig).sso.oidc.loginEnabled = isOidcLoginEnabled;
				} catch (error) {
					this.logger.error('OIDC configuration changed, failed to reload OIDC configuration', {
						error,
					});
				}
			} while (this.reloadPending);
		} finally {
			this.isReloading = false;
		}
	}

	async loadConfigurationFromDatabase(
		decryptSecret = false,
	): Promise<OidcRuntimeConfig | undefined> {
		const configFromDB = await this.settingsRepository.findByKey(OIDC_PREFERENCES_DB_KEY);

		if (configFromDB) {
			try {
				const configValue = jsonParse<OidcConfigDto>(configFromDB.value);

				if (configValue.discoveryEndpoint === '') return undefined;

				const oidcConfig = OidcConfigDto.parse(configValue);

				const discoveryUrl = new URL(oidcConfig.discoveryEndpoint);

				if (oidcConfig.clientSecret && decryptSecret) {
					oidcConfig.clientSecret = await this.cipher.decryptV2(oidcConfig.clientSecret);
				}
				return {
					...oidcConfig,
					discoveryEndpoint: discoveryUrl,
				};
			} catch (error) {
				this.logger.warn(
					'Failed to load OIDC configuration from database, falling back to default configuration.',

					{ error },
				);
			}
		}
		return undefined;
	}

	async loadConfig(decryptSecret = false): Promise<OidcRuntimeConfig> {
		const currentConfig = await this.loadConfigurationFromDatabase(decryptSecret);

		if (currentConfig) {
			return currentConfig;
		}

		return DEFAULT_OIDC_RUNTIME_CONFIG;
	}

	async updateConfig(newConfig: OidcConfigDto) {
		if (newConfig.loginEnabled) {
			assertAuthenticationMethodCanBeEnabled('oidc');
		}

		let discoveryEndpoint: URL;
		try {
			// Validating that discoveryEndpoint is a valid URL
			discoveryEndpoint = new URL(newConfig.discoveryEndpoint);
		} catch (error) {
			this.logger.error(`The provided endpoint is not a valid URL: ${newConfig.discoveryEndpoint}`);
			throw new UserError('Provided discovery endpoint is not a valid URL');
		}
		if (newConfig.clientSecret === OIDC_CLIENT_SECRET_REDACTED_VALUE) {
			newConfig.clientSecret = this.oidcConfig.clientSecret;
		}
		try {
			const discoveredMetadata = await this.createProxyAwareConfiguration(
				discoveryEndpoint,
				newConfig.clientId,
				newConfig.clientSecret,
			);
			// TODO: validate Metadata against features
			this.logger.debug(`Discovered OIDC metadata: ${JSON.stringify(discoveredMetadata)}`);
		} catch (error) {
			this.logger.error('Failed to discover OIDC metadata', { error });
			throw new UserError('Failed to discover OIDC metadata, based on the provided configuration');
		}
		await this.settingsRepository.save({
			key: OIDC_PREFERENCES_DB_KEY,
			value: JSON.stringify({
				...newConfig,
				clientSecret: await this.cipher.encryptV2(newConfig.clientSecret),
			}),
			loadOnStartup: true,
		});

		// TODO: Discuss this in product
		// if (this.oidcConfig.loginEnabled && !newConfig.loginEnabled) {
		// 	 await this.deleteAllOidcIdentities();
		// }

		this.oidcConfig = {
			...newConfig,
			discoveryEndpoint,
		};
		this.cachedOidcConfiguration = undefined; // reset cached configuration
		this.logger.debug(
			`OIDC login is now ${this.oidcConfig.loginEnabled ? 'enabled' : 'disabled'}.`,
		);

		await this.setOidcLoginEnabled(this.oidcConfig.loginEnabled);

		await this.broadcastReloadOIDCConfigurationCommand();
	}

	private async setOidcLoginEnabled(enabled: boolean): Promise<void> {
		const currentAuthenticationMethod = getCurrentAuthenticationMethod();

		if (enabled) {
			assertAuthenticationMethodCanBeEnabled('oidc');
		}

		const targetAuthenticationMethod =
			!enabled && currentAuthenticationMethod === 'oidc' ? 'email' : currentAuthenticationMethod;

		Container.get(GlobalConfig).sso.oidc.loginEnabled = enabled;
		await setCurrentAuthenticationMethod(enabled ? 'oidc' : targetAuthenticationMethod);

		if (!enabled && currentAuthenticationMethod === 'oidc') await emitSsoLoginDisabled('oidc');
	}

	private cachedOidcConfiguration:
		| ({
				configuration: Promise<openidClientTypes.Configuration>;
				validTill: Date;
		  } & OidcRuntimeConfig)
		| undefined;

	/**
	 * Creates a configuration for openid-client whose HTTP calls route through the outbound HTTP factory.
	 */
	private async createProxyAwareConfiguration(
		discoveryUrl: URL,
		clientId: string,
		clientSecret: string,
	): Promise<openidClientTypes.Configuration> {
		await this.loadOpenIdClient();

		const customFetch = this.outboundHttp
			.transport({
				// SSRF is explicitly disabled: the discovery endpoint (and the issuer's
				// token/userinfo endpoints reached with the same `customFetch`) is
				// admin-configured and may legitimately point at an internal IdP, so enabling
				// SSRF protection here would block valid internal setups
				useDefaultSsrfPolicy: 'unsafe',
				// `proxy` defaults = `'env'`
			})
			.asCustomFetch() as unknown as openidClientTypes.CustomFetch;

		const configuration = await this.openidClient.discovery(
			discoveryUrl,
			clientId,
			clientSecret,
			undefined,
			{
				[this.openidClient.customFetch]: customFetch,
			},
		);

		// Reuse the same fetch for token-exchange / userinfo on the returned configuration.
		configuration[this.openidClient.customFetch] = customFetch;

		return configuration;
	}

	private async getOidcConfiguration(): Promise<openidClientTypes.Configuration> {
		const now = Date.now();
		if (
			this.cachedOidcConfiguration === undefined ||
			now >= this.cachedOidcConfiguration.validTill.getTime() ||
			this.oidcConfig.discoveryEndpoint.toString() !==
				this.cachedOidcConfiguration.discoveryEndpoint.toString() ||
			this.oidcConfig.clientId !== this.cachedOidcConfiguration.clientId ||
			this.oidcConfig.clientSecret !== this.cachedOidcConfiguration.clientSecret
		) {
			const configPromise = this.createProxyAwareConfiguration(
				this.oidcConfig.discoveryEndpoint,
				this.oidcConfig.clientId,
				this.oidcConfig.clientSecret,
			);

			const cacheEntry = {
				...this.oidcConfig,
				configuration: configPromise,
				validTill: new Date(Date.now() + 60 * 60 * 1000), // Cache for 1 hour
			};

			this.cachedOidcConfiguration = cacheEntry;

			configPromise.catch(() => {
				if (this.cachedOidcConfiguration === cacheEntry) {
					this.cachedOidcConfiguration = undefined;
				}
			});
		}

		return await this.cachedOidcConfiguration.configuration;
	}
}
