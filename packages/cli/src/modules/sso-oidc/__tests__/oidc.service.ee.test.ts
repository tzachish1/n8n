import type { Mock, Mocked } from 'vitest';
import type { OidcConfigDto } from '@n8n/api-types';
import type { Logger } from '@n8n/backend-common';
import type { HttpTransport, SsrfProtectionService } from '@n8n/backend-network';
import { OutboundHttp } from '@n8n/backend-network';
import { type LocalServer, startServer } from '@n8n/backend-network/testing';
import { mockInstance, mockLogger } from '@n8n/backend-test-utils';
import type { GlobalConfig, SsrfProtectionConfig } from '@n8n/config';
import { Person, ServiceAccount } from '@n8n/db';
import type {
	AuthIdentity,
	AuthIdentityRepository,
	CredentialsEntity,
	CredentialsRepository,
	SettingsRepository,
	UserRepository,
	PersonRepository,
	WorkflowEntity,
	WorkflowRepository,
} from '@n8n/db';
import { Container } from '@n8n/di';
import { mock } from 'vitest-mock-extended';
import type { Cipher, InstanceSettings } from 'n8n-core';
import * as client from 'openid-client';

vi.mock('openid-client', async (importOriginal) => {
	const actual = await importOriginal<typeof import('openid-client')>();
	return {
		...actual,
		discovery: vi.fn(),
		authorizationCodeGrant: vi.fn(),
		fetchUserInfo: vi.fn(),
	};
});

import { BadRequestError, ForbiddenError } from '@n8n/errors';
import type { DynamicCredentialResolver } from '@/modules/dynamic-credentials.ee/database/entities/credential-resolver';
import type { DynamicCredentialResolverRepository } from '@/modules/dynamic-credentials.ee/database/repositories/credential-resolver.repository';
import { type ProvisioningService } from '@/modules/provisioning.ee/provisioning.service.ee';
import type { OauthService } from '@/oauth/oauth.service';
import { Publisher } from '@n8n/backend-services';
import type { EventService, JwtService, UrlService } from '@n8n/backend-services';
import * as ssoHelpers from '@/sso.ee/sso-helpers';

import { OIDC_PREFERENCES_DB_KEY } from '../constants';
import { OidcService } from '../oidc.service.ee';
import type { GraphTokenExchanger } from '../services/graph-token-exchanger.service';

describe('OidcService', () => {
	let oidcService: OidcService;
	let settingsRepository: SettingsRepository;
	let globalConfig: GlobalConfig;
	let instanceSettings: InstanceSettings;
	let cipher: Cipher;
	let logger: Logger;
	let jwtService: JwtService;
	let provisioningService: ProvisioningService;
	let userRepository: UserRepository;
	let personRepository: PersonRepository;
	let authIdentityRepository: AuthIdentityRepository;
	let outboundHttp: Mocked<OutboundHttp>;
	let customFetch: Mock;
	let oauthService: Mocked<OauthService>;
	let credentialsRepository: Mocked<CredentialsRepository>;
	let eventService: Mocked<EventService>;
	let resolverRepository: Mocked<DynamicCredentialResolverRepository>;
	let workflowRepository: Mocked<WorkflowRepository>;
	let graphTokenExchanger: Mocked<GraphTokenExchanger>;

	const mockOidcConfig = {
		clientId: 'test-client-id',
		clientSecret: 'test-client-secret',
		discoveryEndpoint: 'https://example.com/.well-known/openid_configuration',
		scope: 'openid profile email',
		loginEnabled: true,
		loginLabel: 'Login with OIDC',
		loginButtonColor: '#1f2937',
	};
	const configurationWithUserInfo = new client.Configuration(
		{
			issuer: 'https://example.com',
			userinfo_endpoint: 'https://example.com/userinfo',
		},
		mockOidcConfig.clientId,
	);

	const mockConfigFromDB = {
		key: OIDC_PREFERENCES_DB_KEY,
		value: JSON.stringify(mockOidcConfig),
		loadOnStartup: true,
	};

	const setOidcState = (loginEnabled: boolean, isActive: boolean) => {
		vi.spyOn(ssoHelpers, 'isOidcCurrentAuthenticationMethod').mockReturnValue(isActive);
		const svc = oidcService as unknown as { oidcConfig: Record<string, unknown> };
		svc.oidcConfig = { ...svc.oidcConfig, loginEnabled };
	};

	beforeEach(async () => {
		vi.resetAllMocks();
		Container.reset();

		settingsRepository = mock<SettingsRepository>();
		globalConfig = mock<GlobalConfig>({
			sso: { oidc: { loginEnabled: false, graphAutoSeedEnabled: false, graphSeedFailOpen: true } },
		});
		instanceSettings = mock<InstanceSettings>({
			isMultiMain: true,
		});
		cipher = mock<Cipher>();
		logger = mockLogger();
		jwtService = mock<JwtService>();
		provisioningService = mock<ProvisioningService>();
		// loginUser reads the provisioning config to extract the instance role claim
		provisioningService.getConfig = vi.fn().mockResolvedValue({
			scopesInstanceRoleClaimName: 'n8n_instance_role',
			scopesProjectsRolesClaimName: 'n8n_projects',
		});
		userRepository = mock<UserRepository>();
		personRepository = mock<PersonRepository>();
		authIdentityRepository = mock<AuthIdentityRepository>();
		customFetch = vi.fn();
		outboundHttp = mock<OutboundHttp>();
		outboundHttp.transport.mockReturnValue(
			mock<HttpTransport>({ asCustomFetch: () => customFetch }),
		);
		oauthService = mock<OauthService>();
		credentialsRepository = mock<CredentialsRepository>();
		eventService = mock<EventService>();
		resolverRepository = mock<DynamicCredentialResolverRepository>();
		workflowRepository = mock<WorkflowRepository>();
		graphTokenExchanger = mock<GraphTokenExchanger>();
		vi.spyOn(ssoHelpers, 'setCurrentAuthenticationMethod').mockImplementation(
			async () => await Promise.resolve(),
		);

		oidcService = new OidcService(
			settingsRepository,
			authIdentityRepository,
			mock<UrlService>(),
			globalConfig,
			userRepository,
			cipher,
			logger,
			jwtService,
			instanceSettings,
			provisioningService,
			outboundHttp,
			personRepository,
			oauthService,
			credentialsRepository,
			eventService,
			resolverRepository,
			workflowRepository,
			graphTokenExchanger,
		);

		await oidcService.init();
		setOidcState(true, true);
	});

	describe('reload', () => {
		it('should reload OIDC configuration from database', async () => {
			settingsRepository.findByKey = vi.fn().mockResolvedValue(mockConfigFromDB);

			// Mock the discovery endpoint response
			global.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => {
					return await Promise.resolve({
						issuer: 'https://example.com',
						authorization_endpoint: 'https://example.com/auth',
						token_endpoint: 'https://example.com/token',
						userinfo_endpoint: 'https://example.com/userinfo',
						jwks_uri: 'https://example.com/jwks',
					});
				},
			});

			await oidcService.reload();

			expect(settingsRepository.findByKey).toHaveBeenCalledWith(OIDC_PREFERENCES_DB_KEY);
			expect(logger.debug).toHaveBeenCalledWith(
				'OIDC configuration changed, starting to load it from the database',
			);
		});

		it('should handle reload when no config exists in database', async () => {
			settingsRepository.findByKey = vi.fn().mockResolvedValue(null);

			await oidcService.reload();

			expect(logger.warn).toHaveBeenCalledWith(
				'OIDC configuration not found in database, ignoring reload message',
			);
		});

		it('should handle errors during reload', async () => {
			const error = new Error('Database error');
			settingsRepository.findByKey = vi.fn().mockRejectedValue(error);

			await oidcService.reload();

			expect(settingsRepository.findByKey).toHaveBeenCalledTimes(1);
			expect(logger.error).toHaveBeenCalledWith(
				'OIDC configuration changed, failed to reload OIDC configuration',
				{ error },
			);
		});

		it('should process a queued reload notification even when the first reload fails', async () => {
			const firstError = new Error('Transient database error');
			const updatedConfig = {
				...mockOidcConfig,
				clientId: 'updated-client-id',
			};

			let rejectFirstRead!: (reason?: unknown) => void;
			const firstRead = new Promise<never>((_resolve, reject) => {
				rejectFirstRead = reject;
			});

			settingsRepository.findByKey = vi
				.fn()
				.mockReturnValueOnce(firstRead)
				.mockResolvedValueOnce({
					key: OIDC_PREFERENCES_DB_KEY,
					value: JSON.stringify(updatedConfig),
					loadOnStartup: true,
				});

			const firstReload = oidcService.reload();
			// Queue a second notification while the first reload is still in flight.
			await oidcService.reload();

			rejectFirstRead(firstError);
			await firstReload;

			expect(settingsRepository.findByKey).toHaveBeenCalledTimes(2);
			expect(logger.error).toHaveBeenCalledWith(
				'OIDC configuration changed, failed to reload OIDC configuration',
				{ error: firstError },
			);
			expect(oidcService.oidcConfig?.clientId).toBe('updated-client-id');
		});
	});

	describe('loadConfigurationFromDatabase', () => {
		it('should return undefined for empty discovery endpoint', async () => {
			const configWithEmptyEndpoint = {
				...mockOidcConfig,
				discoveryEndpoint: '',
			};

			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: JSON.stringify(configWithEmptyEndpoint),
				loadOnStartup: true,
			});

			const result = await oidcService.loadConfigurationFromDatabase();

			expect(result).toBeUndefined();
		});

		it('should handle invalid JSON in database', async () => {
			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: 'invalid json',
				loadOnStartup: true,
			});

			const result = await oidcService.loadConfigurationFromDatabase();

			expect(result).toBeUndefined();
			expect(logger.warn).toHaveBeenCalledWith(
				'Failed to load OIDC configuration from database, falling back to default configuration.',
				expect.any(Object),
			);
		});

		it('should fill out optional prompt parameter with default value', async () => {
			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: JSON.stringify(mockOidcConfig),
				loadOnStartup: true,
			});

			const result = await oidcService.loadConfigurationFromDatabase();

			expect(result).toEqual({
				clientId: mockOidcConfig.clientId,
				clientSecret: mockOidcConfig.clientSecret,
				loginEnabled: mockOidcConfig.loginEnabled,
				prompt: 'select_account',
				discoveryEndpoint: expect.any(URL),
				authenticationContextClassReference: expect.any(Array),
				additionalScopes: '',
				rpInitiatedLogoutEnabled: false,
			});
		});

		it('should fill out optional authenticationContextClassReference parameter with default value', async () => {
			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: JSON.stringify(mockOidcConfig),
				loadOnStartup: true,
			});

			const result = await oidcService.loadConfigurationFromDatabase();

			expect(result).toEqual({
				clientId: mockOidcConfig.clientId,
				clientSecret: mockOidcConfig.clientSecret,
				loginEnabled: mockOidcConfig.loginEnabled,
				prompt: 'select_account',
				discoveryEndpoint: expect.any(URL),
				authenticationContextClassReference: [],
				additionalScopes: '',
				rpInitiatedLogoutEnabled: false,
			});
		});

		it('should decrypt client secret when requested', async () => {
			const encryptedSecret = 'encrypted-secret';
			const decryptedSecret = 'decrypted-secret';

			cipher.decryptV2 = vi.fn().mockResolvedValue(decryptedSecret);

			const configWithEncryptedSecret = {
				...mockOidcConfig,
				clientSecret: encryptedSecret,
			};

			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: JSON.stringify(configWithEncryptedSecret),
				loadOnStartup: true,
			});

			global.fetch = vi.fn().mockResolvedValue({
				ok: true,
				json: async () => {
					return await Promise.resolve({
						issuer: 'https://example.com',
						authorization_endpoint: 'https://example.com/auth',
						token_endpoint: 'https://example.com/token',
						userinfo_endpoint: 'https://example.com/userinfo',
						jwks_uri: 'https://example.com/jwks',
					});
				},
			});

			const result = await oidcService.loadConfigurationFromDatabase(true);

			expect(cipher.decryptV2).toHaveBeenCalledWith(encryptedSecret);
			expect(result?.clientSecret).toBe(decryptedSecret);
		});

		it('should not issue warnings for default config with empty discoveryEndpoint', async () => {
			const defaultConfig = {
				...mockOidcConfig,
				discoveryEndpoint: '',
			};

			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: JSON.stringify(defaultConfig),
				loadOnStartup: true,
			});

			const result = await oidcService.loadConfigurationFromDatabase();

			expect(result).toBeUndefined();
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('should issue warnings when Zod validation fails', async () => {
			const invalidConfig = {
				...mockOidcConfig,
				discoveryEndpoint: 'not-a-valid-url',
			};

			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: JSON.stringify(invalidConfig),
				loadOnStartup: true,
			});

			const result = await oidcService.loadConfigurationFromDatabase();

			expect(result).toBeUndefined();
			expect(logger.warn).toHaveBeenCalledWith(
				'Failed to load OIDC configuration from database, falling back to default configuration.',
				expect.any(Object),
			);
		});

		it('should not issue warnings for valid complete configuration', async () => {
			settingsRepository.findByKey = vi.fn().mockResolvedValue({
				key: OIDC_PREFERENCES_DB_KEY,
				value: JSON.stringify(mockOidcConfig),
				loadOnStartup: true,
			});

			const result = await oidcService.loadConfigurationFromDatabase();

			expect(result).toEqual({
				clientId: mockOidcConfig.clientId,
				clientSecret: mockOidcConfig.clientSecret,
				loginEnabled: mockOidcConfig.loginEnabled,
				prompt: 'select_account',
				discoveryEndpoint: expect.any(URL),
				authenticationContextClassReference: expect.any(Array),
				additionalScopes: '',
				rpInitiatedLogoutEnabled: false,
			});
			expect(logger.warn).not.toHaveBeenCalled();
		});
	});

	describe('broadcastReloadOIDCConfigurationCommand', () => {
		const mockPublisher = { publishCommand: vi.fn() };
		beforeEach(() => {
			mockInstance(Publisher, mockPublisher);
		});

		it('should publish reload command in multi-main setup', async () => {
			(instanceSettings as any).isMultiMain = true;
			// Trigger broadcast by updating config
			settingsRepository.save = vi.fn().mockResolvedValue(mockConfigFromDB);
			settingsRepository.findByKey = vi.fn().mockResolvedValue(mockConfigFromDB);
			vi.mocked(client.discovery).mockResolvedValue({} as client.Configuration);

			await oidcService.updateConfig(mockOidcConfig as any as OidcConfigDto);

			// In multi-main setup, should attempt to publish
			expect(mockPublisher.publishCommand).toHaveBeenCalledWith({
				command: 'reload-oidc-config',
			});
		});

		it('should persist emailVerifiedRequired through updateConfig', async () => {
			settingsRepository.save = vi.fn().mockResolvedValue(mockConfigFromDB);
			settingsRepository.findByKey = vi.fn().mockResolvedValue(mockConfigFromDB);
			vi.mocked(client.discovery).mockResolvedValue({} as client.Configuration);

			await oidcService.updateConfig({
				...mockOidcConfig,
				emailVerifiedRequired: true,
			} as any as OidcConfigDto);

			expect(settingsRepository.save).toHaveBeenCalledWith(
				expect.objectContaining({
					key: OIDC_PREFERENCES_DB_KEY,
					value: expect.stringContaining('"emailVerifiedRequired":true'),
				}),
			);
		});

		it('should not publish in single main setup', async () => {
			(instanceSettings as any).isMultiMain = false;

			settingsRepository.update = vi.fn().mockResolvedValue(mockConfigFromDB);
			settingsRepository.findByKey = vi.fn().mockResolvedValue(mockConfigFromDB);
			vi.mocked(client.discovery).mockResolvedValue({} as client.Configuration);

			await oidcService.updateConfig(mockOidcConfig as any as OidcConfigDto);

			// Should not attempt to import Publisher in single main setup
			expect(mockPublisher.publishCommand).not.toHaveBeenCalled();
		});
	});

	describe('sso-login-disabled', () => {
		beforeEach(() => {
			mockInstance(Publisher, { publishCommand: vi.fn() });
			settingsRepository.save = vi.fn().mockResolvedValue(mockConfigFromDB);
			vi.mocked(client.discovery).mockResolvedValue({} as client.Configuration);
			vi.spyOn(ssoHelpers, 'emitSsoLoginDisabled').mockResolvedValue();
		});

		const updateLoginEnabled = async (loginEnabled: boolean) =>
			await oidcService.updateConfig({ ...mockOidcConfig, loginEnabled } as any as OidcConfigDto);

		it('is emitted when OIDC login turns off', async () => {
			vi.spyOn(ssoHelpers, 'getCurrentAuthenticationMethod').mockReturnValue('oidc');

			await updateLoginEnabled(false);

			expect(ssoHelpers.setCurrentAuthenticationMethod).toHaveBeenCalledWith('email');
			expect(ssoHelpers.emitSsoLoginDisabled).toHaveBeenCalledExactlyOnceWith('oidc');
		});

		it.each(['email', 'saml', 'ldap'] as const)(
			'is not emitted when OIDC is off and the method is %s',
			async (method) => {
				vi.spyOn(ssoHelpers, 'getCurrentAuthenticationMethod').mockReturnValue(method);

				await updateLoginEnabled(false);

				expect(ssoHelpers.emitSsoLoginDisabled).not.toHaveBeenCalled();
			},
		);

		it('is not emitted when OIDC login turns on', async () => {
			vi.spyOn(ssoHelpers, 'getCurrentAuthenticationMethod').mockReturnValue('email');

			await updateLoginEnabled(true);

			expect(ssoHelpers.setCurrentAuthenticationMethod).toHaveBeenCalledWith('oidc');
			expect(ssoHelpers.emitSsoLoginDisabled).not.toHaveBeenCalled();
		});
	});

	describe('state redirect target', () => {
		beforeEach(() => {
			vi.mocked(jwtService.sign).mockImplementation((_purpose, payload) => JSON.stringify(payload));
			vi.mocked(jwtService.verify).mockImplementation((_purpose, token) => JSON.parse(token));
		});

		it('round-trips the in-app destination through the signed state', () => {
			const { signed } = oidcService.generateState(false, '/workflow/abc?tab=1');

			expect(oidcService.verifyState(signed)).toEqual({
				state: expect.stringMatching(/^n8n_state:/),
				redirectUrl: '/workflow/abc?tab=1',
			});
		});

		it('omits the destination for the home page', () => {
			const { signed } = oidcService.generateState(false, '/');

			expect(oidcService.verifyState(signed)).not.toHaveProperty('redirectUrl');
		});

		it('ignores a destination that is not a string', () => {
			const signed = JSON.stringify({
				state: 'n8n_state:5d3a3f6e-1d2b-4c8a-9e1f-0a1b2c3d4e5f',
				redirectUrl: 42,
			});

			expect(oidcService.verifyState(signed)).not.toHaveProperty('redirectUrl');
		});
	});

	describe('loginUser', () => {
		it('throws an error if authorizationCodeGrant throws an error', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			vi.spyOn(client, 'authorizationCodeGrant').mockRejectedValue(
				new Error('Authorization code grant failed'),
			);

			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const promise = oidcService.loginUser(callbackUrl, storedState, storedNonce);
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow('Invalid authorization code');
		});

		it('logs token-exchange errors with structured oauth fields', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);

			const tokenError = Object.assign(
				new Error('expected expires_in to be a non-negative number'),
				{
					error: 'invalid_token_response',
					error_description: 'expires_in was zero',
					code: 'OAUTH_INVALID_RESPONSE_BODY',
				},
			);
			vi.mocked(client.authorizationCodeGrant).mockRejectedValue(tokenError);

			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			await expect(oidcService.loginUser(callbackUrl, storedState, storedNonce)).rejects.toThrow(
				'Invalid authorization code',
			);

			expect(logger.error).toHaveBeenCalledWith(
				'Failed to exchange authorization code for tokens',
				expect.objectContaining({
					oauthError: 'invalid_token_response',
					oauthErrorDescription: 'expires_in was zero',
					code: 'OAUTH_INVALID_RESPONSE_BODY',
					message: 'expected expires_in to be a non-negative number',
				}),
			);
		});

		it('throws an error if claims() throws an error', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					throw new Error('Claims extraction failed');
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const promise = oidcService.loginUser(callbackUrl, storedState, storedNonce);
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow('Invalid token');
		});

		it('should throw an error if there are no claims', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return undefined;
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const promise = oidcService.loginUser(callbackUrl, storedState, storedNonce);
			await expect(promise).rejects.toThrow(ForbiddenError);
			await expect(promise).rejects.toThrow('No claims found in the OIDC token');
		});

		it('throws an error if fetchUserInfo fails and the ID token has no email claim', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.mocked(client.fetchUserInfo).mockRejectedValue(new Error('Fetch user info failed'));
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const promise = oidcService.loginUser(callbackUrl, storedState, storedNonce);
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow('Invalid token');
		});

		it('falls back to ID token claims when the userinfo request fails', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			oidcService.applySsoProvisioning = vi.fn().mockResolvedValue(undefined);
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({
				user: Object.assign(new Person(), { email: 'john.doe@test.com' }),
			} as any);

			const idTokenClaims = {
				sub: 'valid-subject',
				email: 'john.doe@test.com',
				name: 'John Doe',
				given_name: 'John',
				family_name: 'Doe',
			};
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => idTokenClaims,
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			// Entra rejects the userinfo call when the access token is audienced for
			// the n8n API rather than Microsoft Graph.
			vi.mocked(client.fetchUserInfo).mockRejectedValue(new Error('Invalid token'));

			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const { user } = await oidcService.loginUser(callbackUrl, storedState, storedNonce);

			expect(user.email).toEqual('john.doe@test.com');
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			expect(oidcService.applySsoProvisioning).toHaveBeenCalledWith(
				user,
				idTokenClaims,
				idTokenClaims,
				{
					instanceRole: undefined,
					projectRoleMapping: undefined,
					accessTokenClaimsConsulted: false,
				},
			);
			expect(logger.warn).toHaveBeenCalledWith(
				'Userinfo request failed, falling back to ID token claims',
				expect.objectContaining({ cause: expect.any(String) }),
			);
		});

		it('throws an error if there is no email', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.mocked(client.fetchUserInfo).mockResolvedValue({ email_verified: true } as any);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const promise = oidcService.loginUser(callbackUrl, storedState, storedNonce);
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow('An email is required');
		});

		it('throws an error if the email is invalid', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.spyOn(client, 'fetchUserInfo').mockResolvedValue({
				email_verified: true,
				email: 'invalid-email',
			} as any);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const promise = oidcService.loginUser(callbackUrl, storedState, storedNonce);
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow('Invalid email format');
		});

		it('should return the user if the auth identity already exists', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			oidcService.applySsoProvisioning = vi.fn().mockResolvedValue(undefined);
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({
				user: Object.assign(new Person(), { email: 'john.doe@test.com' }),
			} as any);

			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.spyOn(client, 'fetchUserInfo').mockResolvedValue({
				email_verified: true,
				email: 'john.doe@test.com',
			} as any);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const { user } = await oidcService.loginUser(callbackUrl, storedState, storedNonce);
			expect(user).toBeDefined();
			expect(user.email).toEqual('john.doe@test.com');
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			expect(oidcService.applySsoProvisioning).toHaveBeenCalledWith(
				user,
				{ sub: 'valid-subject' },
				{
					email_verified: true,
					email: 'john.doe@test.com',
				},
				{
					instanceRole: undefined,
					projectRoleMapping: undefined,
					accessTokenClaimsConsulted: false,
				},
			);
		});

		it('should return a user if the user exists but the auth identity does not', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			oidcService.applySsoProvisioning = vi.fn().mockResolvedValue(undefined);
			personRepository.findByEmailWithAuthIdentities = vi
				.fn()
				.mockResolvedValue({ email: 'john.doe@test.com' } as any);

			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.spyOn(client, 'fetchUserInfo').mockResolvedValue({
				email_verified: true,
				email: 'john.doe@test.com',
			} as any);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const { user } = await oidcService.loginUser(callbackUrl, storedState, storedNonce);
			expect(user).toBeDefined();
			expect(user.email).toEqual('john.doe@test.com');
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			expect(oidcService.applySsoProvisioning).toHaveBeenCalledWith(
				user,
				{ sub: 'valid-subject' },
				{
					email_verified: true,
					email: 'john.doe@test.com',
				},
				{
					instanceRole: undefined,
					projectRoleMapping: undefined,
					accessTokenClaimsConsulted: false,
				},
			);
		});

		it('should create a new user if the user does not exist', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			oidcService.applySsoProvisioning = vi.fn().mockResolvedValue(undefined);
			userRepository.manager.transaction = vi
				.fn()
				.mockResolvedValue({ email: 'john.doe@test.com' } as any);

			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.spyOn(client, 'fetchUserInfo').mockResolvedValue({
				email_verified: true,
				email: 'john.doe@test.com',
			} as any);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			const { user } = await oidcService.loginUser(callbackUrl, storedState, storedNonce);
			expect(user).toBeDefined();
			expect(user.email).toEqual('john.doe@test.com');
		});

		it('should deny the login without creating an account when role mapping blocks access', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			provisioningService.assertSsoLoginAllowed = vi
				.fn()
				.mockRejectedValue(new ForbiddenError('Access denied by SSO role mapping configuration'));
			authIdentityRepository.findOne = vi.fn().mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities = vi.fn().mockResolvedValue(null);
			userRepository.manager.transaction = vi.fn();

			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject', n8n_instance_role: 'global:unknown' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.spyOn(client, 'fetchUserInfo').mockResolvedValue({
				email_verified: true,
				email: 'john.doe@test.com',
			} as any);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			await expect(oidcService.loginUser(callbackUrl, storedState, storedNonce)).rejects.toThrow(
				ForbiddenError,
			);

			expect(provisioningService.assertSsoLoginAllowed).toHaveBeenCalledWith(
				expect.objectContaining({ $provider: 'oidc' }),
				'global:unknown',
			);
			// No account creation, no provisioning
			expect(userRepository.manager.transaction).not.toHaveBeenCalled();
			expect(provisioningService.provisionInstanceRoleForUser).not.toHaveBeenCalled();
		});

		it('should deny an existing user without touching their account when role mapping blocks access', async () => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			provisioningService.assertSsoLoginAllowed = vi
				.fn()
				.mockRejectedValue(new ForbiddenError('Access denied by SSO role mapping configuration'));
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({
				user: Object.assign(new Person(), { email: 'john.doe@test.com' }),
			} as any);

			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => {
					return { sub: 'valid-subject' };
				},
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.spyOn(client, 'fetchUserInfo').mockResolvedValue({
				email_verified: true,
				email: 'john.doe@test.com',
			} as any);
			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;

			await expect(oidcService.loginUser(callbackUrl, storedState, storedNonce)).rejects.toThrow(
				ForbiddenError,
			);

			// The account is left untouched — no role changes, no deactivation
			expect(provisioningService.provisionInstanceRoleForUser).not.toHaveBeenCalled();
			expect(provisioningService.provisionExpressionMappedRolesForUser).not.toHaveBeenCalled();
			expect(userRepository.save).not.toHaveBeenCalled();
		});
	});

	describe('callbacks without a UserInfo endpoint', () => {
		const claims = {
			sub: 'user-123',
			email: 'user@example.com',
			email_verified: true,
			given_name: 'Alex',
			family_name: 'Smith',
		};
		const metadata = {
			issuer: 'https://example.com',
			authorization_endpoint: 'https://example.com/auth',
			token_endpoint: 'https://example.com/token',
			jwks_uri: 'https://example.com/jwks',
		};
		const callbackUrl = new URL('https://example.com/callback');

		beforeEach(async () => {
			const actualClient = await vi.importActual<typeof import('openid-client')>('openid-client');
			vi.mocked(client.discovery).mockResolvedValue(
				new client.Configuration(metadata, mockOidcConfig.clientId),
			);
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				id_token: 'valid-id-token',
				claims: () => claims,
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.mocked(client.fetchUserInfo).mockImplementation(actualClient.fetchUserInfo);
			oidcService.verifyState = vi.fn().mockReturnValue({ state: 'valid-state' });
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
		});

		it('uses UserInfo in the test callback when the endpoint is available', async () => {
			const userInfo = { sub: claims.sub, email: 'profile@example.com' };
			vi.mocked(client.discovery).mockResolvedValue(
				new client.Configuration(
					{ ...metadata, userinfo_endpoint: 'https://example.com/userinfo' },
					mockOidcConfig.clientId,
				),
			);
			vi.mocked(client.fetchUserInfo).mockResolvedValue(userInfo);

			const result = await oidcService.processTestCallback(callbackUrl, 'state', 'nonce');

			expect(result).toEqual({ claims, userInfo });
			expect(client.fetchUserInfo).toHaveBeenCalledWith(
				expect.any(client.Configuration),
				'valid-access-token',
				claims.sub,
			);
		});

		// UserInfo is optional when the ID token contains the profile claims.
		it('logs in with ID token profile claims when the endpoint is absent', async () => {
			const user = Object.assign(new Person(), { id: 'user-id', email: claims.email });
			vi.mocked(authIdentityRepository.findOne).mockResolvedValue(mock<AuthIdentity>({ user }));

			const result = await oidcService.loginUser(callbackUrl, 'state', 'nonce');

			expect(result).toEqual({ user, idToken: 'valid-id-token' });
			expect(client.fetchUserInfo).not.toHaveBeenCalled();
		});

		it('rejects a service account linked to the OIDC identity', async () => {
			const serviceAccount = Object.assign(new ServiceAccount(), { id: 'sa-1' });
			vi.mocked(authIdentityRepository.findOne).mockResolvedValue(
				mock<AuthIdentity>({ user: serviceAccount }),
			);

			await expect(oidcService.loginUser(callbackUrl, 'state', 'nonce')).rejects.toThrow(
				ForbiddenError,
			);
		});

		it('returns ID token profile claims in the test callback when the endpoint is absent', async () => {
			const result = await oidcService.processTestCallback(callbackUrl, 'state', 'nonce');

			expect(result).toEqual({ claims, userInfo: claims });
			expect(client.fetchUserInfo).not.toHaveBeenCalled();
		});

		describe('when the UserInfo request fails', () => {
			beforeEach(() => {
				vi.mocked(client.discovery).mockResolvedValue(
					new client.Configuration(
						{ ...metadata, userinfo_endpoint: 'https://example.com/userinfo' },
						mockOidcConfig.clientId,
					),
				);
				vi.mocked(client.fetchUserInfo).mockRejectedValue(new Error('Invalid token'));
			});

			// Keeps Test Connection consistent with the real sign-in path.
			it('returns ID token claims as user info in the test callback', async () => {
				const result = await oidcService.processTestCallback(callbackUrl, 'state', 'nonce');

				expect(result).toEqual({ claims, userInfo: claims });
				expect(client.fetchUserInfo).toHaveBeenCalledWith(
					expect.any(client.Configuration),
					'valid-access-token',
					claims.sub,
				);
			});

			it('rejects the test callback when the ID token has no email claim', async () => {
				vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
					access_token: 'valid-access-token',
					token_type: 'bearer',
					claims: () => ({ sub: claims.sub }),
				} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);

				const promise = oidcService.processTestCallback(callbackUrl, 'state', 'nonce');
				await expect(promise).rejects.toThrow(BadRequestError);
				await expect(promise).rejects.toThrow('Invalid token');
			});
		});
	});

	describe('Graph credential seeding on login', () => {
		const callbackUrl = new URL('https://example.com/callback');
		const user = Object.assign(new Person(), { id: 'user-id', email: 'john.doe@test.com' });
		const graphTokens = {
			access_token: 'graph-access-token',
			refresh_token: 'graph-refresh-token',
			expires_in: 3599,
		};
		const seededTokenData = {
			oauthTokenData: {
				access_token: 'graph-access-token',
				refresh_token: 'graph-refresh-token',
				token_type: 'Bearer',
				expires_in: 3599,
			},
		};

		const credential = (overrides: Partial<CredentialsEntity> = {}) =>
			({
				id: 'cred-1',
				name: 'Graph',
				type: 'microsoftOAuth2Api',
				data: 'encrypted-blob',
				isResolvable: true,
				resolverId: 'resolver-a',
				...overrides,
			}) as CredentialsEntity;

		const workflowUsing = (...credentialIds: string[]) =>
			({
				nodes: [
					{
						name: 'Outlook',
						credentials: Object.fromEntries(
							credentialIds.map((id) => [`type-${id}`, { id, name: id }]),
						),
					},
				],
			}) as unknown as WorkflowEntity;

		const resolverWithValidation = (validation: string) => {
			resolverRepository.findOneBy.mockResolvedValue({
				id: 'resolver-a',
				config: 'encrypted-config',
			} as DynamicCredentialResolver);
			vi.mocked(cipher.decryptV2).mockImplementation(async (value: string) => {
				if (value === 'encrypted-config') return JSON.stringify({ validation });
				return JSON.stringify({ clientId: mockOidcConfig.clientId });
			});
		};

		const enableSeeding = (overrides: Record<string, unknown> = {}) =>
			Object.assign(globalConfig.sso.oidc, {
				graphAutoSeedEnabled: true,
				graphSeedFailOpen: true,
				...overrides,
			});

		const login = async () =>
			await oidcService.loginUser(
				callbackUrl,
				oidcService.generateState().signed,
				oidcService.generateNonce().signed,
			);

		const seededWith = (call = 0) => {
			const [seededCredential, data, identity, resolverId, metadata] =
				oauthService.saveDynamicCredential.mock.calls[call];
			return { seededCredential, data, identity, resolverId, metadata };
		};

		const expectNoGraphEvents = () =>
			expect(eventService.emit).not.toHaveBeenCalledWith(
				expect.stringMatching(/^oidc-graph-token-/),
				expect.anything(),
			);

		beforeEach(() => {
			// init() loads the empty default when the settings row is absent.
			// A configured instance carries the saved client credentials.
			const svc = oidcService as unknown as { oidcConfig: Record<string, unknown> };
			svc.oidcConfig = {
				...svc.oidcConfig,
				clientId: mockOidcConfig.clientId,
				clientSecret: mockOidcConfig.clientSecret,
			};
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
			oidcService.applySsoProvisioning = vi.fn().mockResolvedValue(undefined);
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({ user });
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'user-api-access-token',
				token_type: 'bearer',
				claims: () => ({ sub: 'valid-subject' }),
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.mocked(client.fetchUserInfo).mockResolvedValue({
				sub: 'valid-subject',
				email: 'john.doe@test.com',
				email_verified: true,
			});

			resolverRepository.findIdsByOidcSeedSource.mockResolvedValue(['resolver-a']);
			credentialsRepository.findResolvableByResolverIds.mockResolvedValue([credential()]);
			credentialsRepository.findResolvableByIds.mockResolvedValue([]);
			workflowRepository.findByCredentialResolverId.mockResolvedValue([]);
			workflowRepository.findByIds.mockResolvedValue([]);
			graphTokenExchanger.exchange.mockResolvedValue(graphTokens);
			oauthService.saveDynamicCredential.mockResolvedValue(undefined);
			vi.mocked(cipher.decryptV2).mockResolvedValue(
				JSON.stringify({ clientId: mockOidcConfig.clientId }),
			);
		});

		it('does nothing when auto-seed is disabled', async () => {
			await expect(login()).resolves.toMatchObject({ user });

			expect(resolverRepository.findIdsByOidcSeedSource).not.toHaveBeenCalled();
			expect(graphTokenExchanger.exchange).not.toHaveBeenCalled();
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
			expectNoGraphEvents();
		});

		it('exchanges the login access token and seeds the Graph token into opted-in credentials', async () => {
			enableSeeding();

			await expect(login()).resolves.toMatchObject({ user });

			expect(resolverRepository.findIdsByOidcSeedSource).toHaveBeenCalledWith('oidc');
			expect(graphTokenExchanger.exchange).toHaveBeenCalledWith({
				userId: 'user-id',
				clientId: 'test-client-id',
				clientSecret: 'test-client-secret',
				userAccessToken: 'user-api-access-token',
				resolveTokenEndpoint: expect.any(Function),
			});
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
			const { seededCredential, data, identity, resolverId, metadata } = seededWith();
			expect(seededCredential).toEqual(credential());
			expect(data).toEqual(seededTokenData);
			expect(identity).toBe('graph-access-token');
			expect(resolverId).toBe('resolver-a');
			expect(metadata).toEqual({
				source: 'oidc-self-seed',
				enrolledAt: expect.any(Number),
				userId: 'user-id',
			});
			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-captured', {
				userId: 'user-id',
				resolverId: 'resolver-a',
				credentialId: 'cred-1',
				credentialType: 'microsoftOAuth2Api',
			});
		});

		it('resolves the OBO token endpoint from OIDC discovery', async () => {
			enableSeeding();
			// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(
				new client.Configuration(
					{
						issuer: 'https://example.com',
						userinfo_endpoint: 'https://example.com/userinfo',
						token_endpoint: 'https://example.com/token',
					},
					mockOidcConfig.clientId,
				),
			);

			await login();

			const [{ resolveTokenEndpoint }] = graphTokenExchanger.exchange.mock.calls[0];
			await expect(resolveTokenEndpoint()).resolves.toBe('https://example.com/token');
		});

		it('seeds after linking an existing account by email', async () => {
			enableSeeding();
			authIdentityRepository.findOne = vi.fn().mockResolvedValue(null);
			personRepository.findByEmailWithAuthIdentities = vi.fn().mockResolvedValue(user);
			authIdentityRepository.create = vi.fn().mockReturnValue({});
			authIdentityRepository.save = vi.fn().mockResolvedValue({});

			await login();

			expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
			expect(seededWith().metadata).toMatchObject({ userId: 'user-id' });
		});

		it('skips with no_resolvers_configured when no resolver opted in', async () => {
			enableSeeding();
			resolverRepository.findIdsByOidcSeedSource.mockResolvedValue([]);

			await login();

			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-skipped', {
				userId: 'user-id',
				reason: 'no_resolvers_configured',
			});
			expect(graphTokenExchanger.exchange).not.toHaveBeenCalled();
		});

		it('treats a failing resolver query as no opted-in resolvers', async () => {
			enableSeeding();
			resolverRepository.findIdsByOidcSeedSource.mockRejectedValue(new Error('table unavailable'));

			await expect(login()).resolves.toMatchObject({ user });

			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('failed to query opted-in resolvers'),
				{ error: 'table unavailable' },
			);
			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-skipped', {
				userId: 'user-id',
				reason: 'no_resolvers_configured',
			});
		});

		it('skips with no_user_access_token when the login returned no access token', async () => {
			enableSeeding();
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				token_type: 'bearer',
				claims: () => ({ sub: 'valid-subject' }),
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);

			await login();

			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-skipped', {
				userId: 'user-id',
				reason: 'no_user_access_token',
			});
			expect(graphTokenExchanger.exchange).not.toHaveBeenCalled();
		});

		it('stops without seeding when the exchange failed open', async () => {
			enableSeeding();
			graphTokenExchanger.exchange.mockResolvedValue(null);

			await expect(login()).resolves.toMatchObject({ user });

			expect(credentialsRepository.findResolvableByResolverIds).not.toHaveBeenCalled();
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
		});

		it('blocks the login when the exchange fails closed', async () => {
			enableSeeding({ graphSeedFailOpen: false });
			graphTokenExchanger.exchange.mockRejectedValue(
				new Error('OBO exchange failed: invalid_client'),
			);

			await expect(login()).rejects.toThrow('OBO exchange failed: invalid_client');
		});

		it('skips with no_refresh_token when the OBO response has no refresh token', async () => {
			enableSeeding();
			graphTokenExchanger.exchange.mockResolvedValue({ ...graphTokens, refresh_token: undefined });

			await login();

			expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-skipped', {
				userId: 'user-id',
				reason: 'no_refresh_token',
			});
			expect(credentialsRepository.findResolvableByResolverIds).not.toHaveBeenCalled();
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
		});

		describe('resolver identity', () => {
			it('passes the login access token as identity to JWT-claim resolvers', async () => {
				enableSeeding();
				resolverWithValidation('oauth2-jwt-claim');

				await login();

				const { data, identity } = seededWith();
				expect(identity).toBe('user-api-access-token');
				expect(data).toEqual(seededTokenData);
			});

			it('passes the Graph token as identity to other resolvers', async () => {
				enableSeeding();
				resolverWithValidation('oauth2-userinfo');

				await login();

				expect(seededWith().identity).toBe('graph-access-token');
			});

			it('falls back to the Graph token when the resolver config cannot be read', async () => {
				enableSeeding();
				resolverRepository.findOneBy.mockRejectedValue(new Error('table unavailable'));

				await login();

				expect(seededWith().identity).toBe('graph-access-token');
				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('failed to read resolver config'),
					expect.objectContaining({ resolverId: 'resolver-a' }),
				);
			});

			it('reads each resolver config once per login', async () => {
				enableSeeding();
				resolverWithValidation('oauth2-jwt-claim');
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([
					credential({ id: 'cred-a' }),
					credential({ id: 'cred-b' }),
				]);

				await login();

				expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(2);
				expect(resolverRepository.findOneBy).toHaveBeenCalledTimes(1);
				expect(
					vi.mocked(cipher.decryptV2).mock.calls.filter(([value]) => value === 'encrypted-config'),
				).toHaveLength(1);
			});
		});

		describe('candidate discovery', () => {
			it('skips non-Graph credentials and credentials with a different OAuth clientId', async () => {
				enableSeeding();
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([
					credential({ id: 'cred-jira', type: 'jiraSoftwareCloudApi' }),
					credential({
						id: 'cred-other-app',
						type: 'microsoftOutlookOAuth2Api',
						data: 'encrypted-other-client',
					}),
					credential({ id: 'cred-valid', type: 'microsoftOutlookOAuth2Api' }),
				]);
				vi.mocked(cipher.decryptV2).mockImplementation(async (value: string) => {
					if (value === 'encrypted-other-client') {
						return JSON.stringify({ clientId: 'different-entra-app-id' });
					}
					return JSON.stringify({ clientId: mockOidcConfig.clientId });
				});

				await login();

				expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
				expect(seededWith().seededCredential.id).toBe('cred-valid');
			});

			it('seeds an unbound credential shared by workflows under every opted-in resolver', async () => {
				enableSeeding();
				resolverRepository.findIdsByOidcSeedSource.mockResolvedValue(['resolver-a', 'resolver-b']);
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([]);
				workflowRepository.findByCredentialResolverId
					.mockResolvedValueOnce([{ id: 'wf-a' } as WorkflowEntity])
					.mockResolvedValueOnce([{ id: 'wf-b' } as WorkflowEntity]);
				workflowRepository.findByIds
					.mockResolvedValueOnce([workflowUsing('cred-shared')])
					.mockResolvedValueOnce([workflowUsing('cred-shared')]);
				credentialsRepository.findResolvableByIds.mockResolvedValue([
					credential({ id: 'cred-shared', resolverId: null }),
				]);

				await login();

				expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(2);
				expect(seededWith(0).resolverId).toBe('resolver-a');
				expect(seededWith(1).resolverId).toBe('resolver-b');
			});

			it('seeds every credential bound to an opted-in resolver', async () => {
				enableSeeding();
				resolverRepository.findIdsByOidcSeedSource.mockResolvedValue(['resolver-a', 'resolver-b']);
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([
					credential({ id: 'cred-a', resolverId: 'resolver-a' }),
					credential({ id: 'cred-b', resolverId: 'resolver-b', type: 'microsoftOutlookOAuth2Api' }),
				]);

				await login();

				expect(credentialsRepository.findResolvableByResolverIds).toHaveBeenCalledWith([
					'resolver-a',
					'resolver-b',
				]);
				expect(eventService.emit).toHaveBeenCalledWith(
					'oidc-graph-token-captured',
					expect.objectContaining({ credentialId: 'cred-a', resolverId: 'resolver-a' }),
				);
				expect(eventService.emit).toHaveBeenCalledWith(
					'oidc-graph-token-captured',
					expect.objectContaining({
						credentialId: 'cred-b',
						resolverId: 'resolver-b',
						credentialType: 'microsoftOutlookOAuth2Api',
					}),
				);
			});

			it('seeds credentials used by workflows bound to an opted-in resolver', async () => {
				enableSeeding();
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([]);
				workflowRepository.findByCredentialResolverId.mockResolvedValue([
					{ id: 'wf-1', name: 'Mail' },
				]);
				workflowRepository.findByIds.mockResolvedValue([workflowUsing('cred-wf')]);
				credentialsRepository.findResolvableByIds.mockResolvedValue([
					credential({ id: 'cred-wf', resolverId: null }),
				]);

				await login();

				expect(workflowRepository.findByCredentialResolverId).toHaveBeenCalledWith('resolver-a');
				expect(workflowRepository.findByIds).toHaveBeenCalledWith(['wf-1'], { fields: ['nodes'] });
				expect(credentialsRepository.findResolvableByIds).toHaveBeenCalledWith(['cred-wf']);
				expect(seededWith().resolverId).toBe('resolver-a');
			});

			it("seeds a credential reachable both ways once, under the credential's own resolver", async () => {
				enableSeeding();
				resolverRepository.findIdsByOidcSeedSource.mockResolvedValue([
					'resolver-cred',
					'resolver-wf',
				]);
				const dual = credential({ id: 'cred-dual', resolverId: 'resolver-cred' });
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([dual]);
				workflowRepository.findByCredentialResolverId.mockImplementation(async (resolverId) =>
					resolverId === 'resolver-wf' ? [{ id: 'wf-1', name: 'Mail' }] : [],
				);
				workflowRepository.findByIds.mockResolvedValue([workflowUsing('cred-dual')]);
				credentialsRepository.findResolvableByIds.mockResolvedValue([dual]);

				await login();

				expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
				expect(seededWith().resolverId).toBe('resolver-cred');
			});

			it('skips workflow-discovered credentials bound to a resolver that did not opt in', async () => {
				enableSeeding();
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([]);
				workflowRepository.findByCredentialResolverId.mockResolvedValue([
					{ id: 'wf-1', name: 'Mail' },
				]);
				workflowRepository.findByIds.mockResolvedValue([workflowUsing('cred-other')]);
				credentialsRepository.findResolvableByIds.mockResolvedValue([
					credential({ id: 'cred-other', resolverId: 'resolver-not-opted-in' }),
				]);

				await login();

				expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
			});

			it('ignores workflow nodes without credentials', async () => {
				enableSeeding();
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([]);
				workflowRepository.findByCredentialResolverId.mockResolvedValue([
					{ id: 'wf-1', name: 'Mail' },
				]);
				workflowRepository.findByIds.mockResolvedValue([
					{ nodes: [{ name: 'Set' }] } as unknown as WorkflowEntity,
					{ nodes: [] } as unknown as WorkflowEntity,
				]);

				await login();

				expect(credentialsRepository.findResolvableByIds).toHaveBeenCalledWith([]);
				expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
			});

			it('still seeds credential-level bindings when the workflow lookup fails', async () => {
				enableSeeding();
				workflowRepository.findByCredentialResolverId.mockRejectedValue(
					new Error('workflow table down'),
				);

				await login();

				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('failed to load workflow resolver bindings'),
					{ error: 'workflow table down' },
				);
				expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
			});

			it('emits seed-failed and keeps the login when the candidate lookup fails open', async () => {
				enableSeeding();
				resolverRepository.findIdsByOidcSeedSource.mockResolvedValue(['resolver-a', 'resolver-b']);
				credentialsRepository.findResolvableByResolverIds.mockRejectedValue(new Error('db down'));

				await expect(login()).resolves.toMatchObject({ user });

				expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-seed-failed', {
					userId: 'user-id',
					resolverId: 'resolver-a,resolver-b',
					errorMessage: 'db down',
				});
			});

			it('blocks the login when the candidate lookup fails closed', async () => {
				enableSeeding({ graphSeedFailOpen: false });
				credentialsRepository.findResolvableByResolverIds.mockRejectedValue(new Error('db down'));

				await expect(login()).rejects.toThrow('db down');
			});
		});

		describe('per-credential failures', () => {
			it('continues with the next credential when failing open', async () => {
				enableSeeding();
				credentialsRepository.findResolvableByResolverIds.mockResolvedValue([
					credential({ id: 'cred-fail' }),
					credential({ id: 'cred-ok' }),
				]);
				oauthService.saveDynamicCredential
					.mockRejectedValueOnce(new Error('resolver unavailable'))
					.mockResolvedValueOnce(undefined);

				await expect(login()).resolves.toMatchObject({ user });

				expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(2);
				expect(eventService.emit).toHaveBeenCalledWith('oidc-graph-token-seed-failed', {
					userId: 'user-id',
					resolverId: 'resolver-a',
					credentialId: 'cred-fail',
					errorMessage: 'resolver unavailable',
				});
				expect(eventService.emit).toHaveBeenCalledWith(
					'oidc-graph-token-captured',
					expect.objectContaining({ credentialId: 'cred-ok' }),
				);
			});

			it('blocks the login when failing closed', async () => {
				enableSeeding({ graphSeedFailOpen: false });
				oauthService.saveDynamicCredential.mockRejectedValue(new Error('storage unavailable'));

				await expect(login()).rejects.toThrow('storage unavailable');

				expect(eventService.emit).toHaveBeenCalledWith(
					'oidc-graph-token-seed-failed',
					expect.objectContaining({ credentialId: 'cred-1' }),
				);
			});
		});

		it('does not seed from the test login callback', async () => {
			enableSeeding();
			oidcService.verifyState = vi.fn().mockReturnValue({ state: 'valid-state' });
			// @ts-expect-error - createProxyAwareConfiguration is private and only accessible within class 'OidcService'
			oidcService.createProxyAwareConfiguration = vi
				.fn()
				.mockResolvedValue(configurationWithUserInfo);

			const result = await oidcService.processTestCallback(callbackUrl, 'state', 'nonce');

			expect(result.claims).toEqual({ sub: 'valid-subject' });
			expect(graphTokenExchanger.exchange).not.toHaveBeenCalled();
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
		});
	});

	describe('isEmailVerifiedForLinking', () => {
		const setEmailVerifiedRequired = (emailVerifiedRequired: boolean) => {
			const svc = oidcService as unknown as { oidcConfig: Record<string, unknown> };
			svc.oidcConfig = { ...svc.oidcConfig, emailVerifiedRequired };
		};

		it.each([true, 'true', undefined])('accepts %s by default', (value) => {
			setEmailVerifiedRequired(false);
			expect(oidcService.isEmailVerifiedForLinking(value)).toBe(true);
		});

		it.each([false, 'false'])('rejects an explicit %s', (value) => {
			setEmailVerifiedRequired(false);
			expect(oidcService.isEmailVerifiedForLinking(value)).toBe(false);
		});

		it('rejects an absent claim when verification is required', () => {
			setEmailVerifiedRequired(true);
			expect(oidcService.isEmailVerifiedForLinking(undefined)).toBe(false);
			expect(oidcService.isEmailVerifiedForLinking(true)).toBe(true);
		});
	});

	describe('login flow requires OIDC to be the active, enabled method', () => {
		const login = async () =>
			await oidcService.loginUser(
				new URL('https://example.com/callback'),
				oidcService.generateState().signed,
				oidcService.generateNonce().signed,
			);

		it('generateLoginUrl is rejected when login is disabled', async () => {
			setOidcState(false, true);
			await expect(oidcService.generateLoginUrl()).rejects.toThrow(ForbiddenError);
		});

		it('generateLoginUrl is rejected when another method is active', async () => {
			setOidcState(true, false);
			await expect(oidcService.generateLoginUrl()).rejects.toThrow(ForbiddenError);
		});

		it('loginUser is rejected and issues no session when login is disabled', async () => {
			setOidcState(false, true);
			await expect(login()).rejects.toThrow(ForbiddenError);
			expect(client.authorizationCodeGrant).not.toHaveBeenCalled();
			expect(authIdentityRepository.findOne).not.toHaveBeenCalled();
		});

		it('loginUser is rejected when another method is active', async () => {
			setOidcState(true, false);
			await expect(login()).rejects.toThrow(ForbiddenError);
			expect(client.authorizationCodeGrant).not.toHaveBeenCalled();
		});
	});

	describe('applySsoProvisioning', () => {
		const claims = { sub: 'user-123', n8n_instance_role: 'global:member' };
		const userInfo = { email: 'test@example.com', email_verified: true };
		const user = Object.assign(new Person(), { id: 'user-id' });

		beforeEach(() => {
			oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
			oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
			// @ts-expect-error - getOidcConfiguration is private
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => claims,
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			vi.mocked(client.fetchUserInfo).mockResolvedValue(userInfo as any);
		});

		it('calls provisionExpressionMappedRolesForUser when expression mapping is enabled', async () => {
			provisioningService.isExpressionMappingEnabled = vi.fn().mockResolvedValue(true);
			provisioningService.provisionExpressionMappedRolesForUser = vi
				.fn()
				.mockResolvedValue(undefined);
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({ user });

			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;
			await oidcService.loginUser(callbackUrl, storedState, storedNonce);

			expect(provisioningService.provisionExpressionMappedRolesForUser).toHaveBeenCalledWith(
				user,
				expect.objectContaining({ $provider: 'oidc' }),
			);
			expect(provisioningService.provisionInstanceRoleForUser).not.toHaveBeenCalled();
			expect(provisioningService.provisionProjectRolesForUser).not.toHaveBeenCalled();
		});

		it('falls through to direct-claim provisioning when expression mapping is disabled', async () => {
			provisioningService.isExpressionMappingEnabled = vi.fn().mockResolvedValue(false);
			provisioningService.getConfig = vi.fn().mockResolvedValue({
				scopesInstanceRoleClaimName: 'n8n_instance_role',
				scopesProjectsRolesClaimName: 'n8n_projects',
			});
			provisioningService.provisionInstanceRoleForUser = vi.fn().mockResolvedValue(undefined);
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({ user });

			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;
			await oidcService.loginUser(callbackUrl, storedState, storedNonce);

			expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenCalledWith(
				user,
				'global:member',
			);
			expect(provisioningService.provisionExpressionMappedRolesForUser).not.toHaveBeenCalled();
		});

		it('passes a single-string project role claim to provisionProjectRolesForUser', async () => {
			const claimsWithSingleProjectRole = {
				...claims,
				n8n_projects: 'project-1:editor',
			};
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => claimsWithSingleProjectRole,
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			provisioningService.isExpressionMappingEnabled = vi.fn().mockResolvedValue(false);
			provisioningService.getConfig = vi.fn().mockResolvedValue({
				scopesInstanceRoleClaimName: 'n8n_instance_role',
				scopesProjectsRolesClaimName: 'n8n_projects',
			});
			provisioningService.provisionInstanceRoleForUser = vi.fn().mockResolvedValue(undefined);
			provisioningService.provisionProjectRolesForUser = vi.fn().mockResolvedValue(undefined);
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({ user });

			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;
			await oidcService.loginUser(callbackUrl, storedState, storedNonce);

			expect(provisioningService.provisionProjectRolesForUser).toHaveBeenCalledWith(
				user.id,
				'project-1:editor',
			);
		});

		it('logs a diagnostic warning but does not use unmapped claim keys when the configured instance role claim is missing', async () => {
			vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
				access_token: 'valid-access-token',
				token_type: 'bearer',
				claims: () => ({ sub: 'user-123', roles: 'global:admin' }),
			} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			provisioningService.isExpressionMappingEnabled = vi.fn().mockResolvedValue(false);
			provisioningService.provisionInstanceRoleForUser = vi.fn().mockResolvedValue(undefined);
			authIdentityRepository.findOne = vi.fn().mockResolvedValue({ user });

			const callbackUrl = new URL('https://example.com/callback');
			const storedState = oidcService.generateState().signed;
			const storedNonce = oidcService.generateNonce().signed;
			await oidcService.loginUser(callbackUrl, storedState, storedNonce);

			expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenCalledWith(
				user,
				undefined,
			);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('configured instance role claim was missing'),
				{ configuredClaimName: 'n8n_instance_role', candidateClaimFound: 'roles' },
			);
		});

		describe('access token fallback (Azure Entra v1 token edge case)', () => {
			let signAccessToken: (payload: Record<string, unknown>, aud?: string) => Promise<string>;
			const jwksUri = 'https://idp.example.com/.well-known/jwks.json';
			const issuer = 'https://idp.example.com';

			const buildUnsignedJwt = (payload: object): string => {
				const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
					'base64url',
				);
				const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
				return `${header}.${body}.signature-not-checked`;
			};

			const mockTokens = (accessToken: string, idTokenClaims: Record<string, unknown>) => {
				vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
					access_token: accessToken,
					token_type: 'bearer',
					claims: () => idTokenClaims,
				} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
			};

			const login = async () =>
				await oidcService.loginUser(
					new URL('https://example.com/callback'),
					oidcService.generateState().signed,
					oidcService.generateNonce().signed,
				);

			beforeEach(async () => {
				const { exportJWK, generateKeyPair, SignJWT } = await import('jose');
				const { privateKey, publicKey } = await generateKeyPair('RS256');
				const publicJwk = { ...(await exportJWK(publicKey)), kid: 'test-kid', use: 'sig' };

				signAccessToken = async (
					payload: Record<string, unknown>,
					aud = oidcService['oidcConfig'].clientId || 'test-client-id',
				) =>
					await new SignJWT(payload)
						.setProtectedHeader({ alg: 'RS256', kid: 'test-kid' })
						.setIssuer(issuer)
						.setAudience(aud)
						.setExpirationTime('5m')
						.sign(privateKey);

				oidcService['oidcConfig'] = {
					...oidcService['oidcConfig'],
					clientId: 'test-client-id',
				};
				oidcService['jwksCache'] = null;
				// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
				oidcService.getOidcConfiguration = vi.fn().mockResolvedValue({
					serverMetadata: () => ({
						issuer,
						jwks_uri: jwksUri,
						userinfo_endpoint: 'https://idp.example.com/userinfo',
					}),
				});
				outboundHttp.transport = vi.fn().mockReturnValue({
					asCustomFetch: () =>
						vi.fn().mockResolvedValue({
							ok: true,
							json: async () => ({ keys: [publicJwk] }),
						}),
				});

				provisioningService.isExpressionMappingEnabled = vi.fn().mockResolvedValue(false);
				provisioningService.getConfig = vi.fn().mockResolvedValue({
					scopesInstanceRoleClaimName: 'roles',
					scopesProjectsRolesClaimName: 'n8n_projects',
					scopesProvisionInstanceRole: true,
					scopesProvisionProjectRoles: false,
				});
				provisioningService.provisionInstanceRoleForUser = vi.fn().mockResolvedValue(undefined);
				authIdentityRepository.findOne = vi.fn().mockResolvedValue({ user });
			});

			it('uses verified access-token claims for both login gate and provisioning when ID token has no roles claim', async () => {
				const signedToken = await signAccessToken({ sub: 'user-123', roles: ['global:admin'] });
				mockTokens(signedToken, { sub: 'user-123' });

				await login();

				expect(provisioningService.assertSsoLoginAllowed).toHaveBeenCalledWith(expect.anything(), [
					'global:admin',
				]);
				expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenCalledWith(user, [
					'global:admin',
				]);
				expect(logger.info).toHaveBeenCalledWith(
					'OIDC provisioning lookup',
					expect.objectContaining({
						instanceRoleClaimPresent: true,
						accessTokenClaimsConsulted: true,
					}),
				);
			});

			it('rejects unverified or wrong-audience access tokens instead of reading their claims', async () => {
				mockTokens(buildUnsignedJwt({ sub: 'user-123', roles: 'global:admin' }), {
					sub: 'user-123',
				});

				await login();

				expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenCalledWith(
					user,
					undefined,
				);

				const graphToken = await signAccessToken(
					{ sub: 'user-123', roles: 'global:admin' },
					'https://graph.microsoft.com',
				);
				mockTokens(graphToken, { sub: 'user-123' });

				await login();

				expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenLastCalledWith(
					user,
					undefined,
				);
			});

			it('does not consult access-token claims when ID token already provides roles', async () => {
				const signedToken = await signAccessToken({ sub: 'user-123', roles: 'global:owner' });
				mockTokens(signedToken, {
					sub: 'user-123',
					roles: 'global:admin',
					n8n_projects: ['proj-1:editor'],
				});

				await login();

				expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenCalledWith(
					user,
					'global:admin',
				);
				expect(logger.info).toHaveBeenCalledWith(
					'OIDC provisioning lookup',
					expect.objectContaining({ accessTokenClaimsConsulted: false }),
				);
			});

			it('passes undefined through when neither ID token nor access token has roles', async () => {
				const signedToken = await signAccessToken({ sub: 'user-123' });
				mockTokens(signedToken, { sub: 'user-123' });

				await login();

				expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenCalledWith(
					user,
					undefined,
				);
			});

			it('handles non-JWT (opaque) access tokens by skipping the fallback', async () => {
				mockTokens('opaque-not-a-jwt', { sub: 'user-123' });

				await login();

				expect(provisioningService.provisionInstanceRoleForUser).toHaveBeenCalledWith(
					user,
					undefined,
				);
			});

			it('uses verified access-token claims for project role mapping when ID token has none', async () => {
				provisioningService.getConfig = vi.fn().mockResolvedValue({
					scopesInstanceRoleClaimName: 'roles',
					scopesProjectsRolesClaimName: 'n8n_projects',
					scopesProvisionInstanceRole: false,
					scopesProvisionProjectRoles: true,
				});
				provisioningService.provisionProjectRolesForUser = vi.fn().mockResolvedValue(undefined);
				const signedToken = await signAccessToken({
					sub: 'user-123',
					n8n_projects: ['proj-1:editor'],
				});
				mockTokens(signedToken, {
					sub: 'user-123',
				});

				await login();

				expect(provisioningService.provisionProjectRolesForUser).toHaveBeenCalledWith(user.id, [
					'proj-1:editor',
				]);
			});
		});
	});

	describe('createProxyAwareConfiguration', () => {
		const discoveryUrl = new URL('https://example.com/.well-known/openid-configuration');
		const clientId = 'test-client';
		const clientSecret = 'test-secret';

		const createConfiguration = async () =>
			// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return
			(await (oidcService as any).createProxyAwareConfiguration(
				discoveryUrl,
				clientId,
				clientSecret,
			)) as client.Configuration;

		it("obtains the custom fetch from the factory transport with SSRF 'disabled'", async () => {
			vi.mocked(client.discovery).mockResolvedValue({} as client.Configuration);

			await createConfiguration();

			// The discovery / token / userinfo endpoints are admin-configured and may
			// legitimately point at an internal IdP, so SSRF protection is disabled.
			expect(outboundHttp.transport).toHaveBeenCalledWith({ useDefaultSsrfPolicy: 'unsafe' });
		});

		it('always calls discovery with the factory customFetch (no proxy/no-proxy branch)', async () => {
			const discoverySpy = vi
				.spyOn(client, 'discovery')
				.mockResolvedValue({} as client.Configuration);

			await createConfiguration();

			expect(discoverySpy).toHaveBeenCalledWith(
				discoveryUrl,
				clientId,
				clientSecret,
				undefined,
				expect.objectContaining({
					[client.customFetch]: customFetch,
				}),
			);
		});

		it('sets the factory customFetch on the returned configuration', async () => {
			vi.mocked(client.discovery).mockResolvedValue({} as client.Configuration);

			const result = await createConfiguration();

			expect(result[client.customFetch]).toBe(customFetch);
		});
	});

	describe('getOidcConfiguration', () => {
		const getConfiguration = async () =>
			// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return
			(await (oidcService as any).getOidcConfiguration()) as client.Configuration;

		it('caches configuration across multiple calls on successful discovery', async () => {
			const mockConfig = {} as client.Configuration;
			vi.mocked(client.discovery).mockResolvedValue(mockConfig);

			const first = await getConfiguration();
			const second = await getConfiguration();

			expect(first).toBe(mockConfig);
			expect(second).toBe(mockConfig);
			expect(client.discovery).toHaveBeenCalledTimes(1);
		});

		it('clears cached configuration when discovery fails so subsequent calls retry', async () => {
			const discoveryError = new Error('fetch failed');
			const mockConfig = {} as client.Configuration;

			vi.mocked(client.discovery)
				.mockRejectedValueOnce(discoveryError)
				.mockResolvedValueOnce(mockConfig);

			// First attempt fails
			await expect(getConfiguration()).rejects.toThrow('fetch failed');

			// Second attempt retries discovery and succeeds
			const result = await getConfiguration();
			expect(result).toBe(mockConfig);
			expect(client.discovery).toHaveBeenCalledTimes(2);
		});

		it('shares the in-flight discovery promise between concurrent callers', async () => {
			let resolveDiscovery: (value: client.Configuration) => void = () => {};
			const discoveryPromise = new Promise<client.Configuration>((resolve) => {
				resolveDiscovery = resolve;
			});
			vi.mocked(client.discovery).mockReturnValue(discoveryPromise);

			const firstCall = getConfiguration();
			const secondCall = getConfiguration();

			// Yield the microtask queue so loadOpenIdClient completes and discovery is invoked
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(client.discovery).toHaveBeenCalledTimes(1);

			const mockConfig = {} as client.Configuration;
			resolveDiscovery(mockConfig);

			const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);
			expect(firstResult).toBe(mockConfig);
			expect(secondResult).toBe(mockConfig);
			expect(client.discovery).toHaveBeenCalledTimes(1);
		});

		it('does not overwrite newer configuration if an earlier failed discovery settles later', async () => {
			let rejectFirstDiscovery: (err: Error) => void = () => {};
			const firstDiscoveryPromise = new Promise<client.Configuration>((_, reject) => {
				rejectFirstDiscovery = reject;
			});

			vi.mocked(client.discovery).mockReturnValueOnce(firstDiscoveryPromise);

			// Start first discovery
			const firstCall = getConfiguration();

			// Simulate config update or reset before first discovery settles
			const newerMockConfig = {} as client.Configuration;
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const serviceAny = oidcService as any;
			const newerCacheEntry = {
				...serviceAny.oidcConfig,
				configuration: Promise.resolve(newerMockConfig),
				validTill: new Date(Date.now() + 60 * 60 * 1000),
			};
			serviceAny.cachedOidcConfiguration = newerCacheEntry;

			// Now reject first discovery
			rejectFirstDiscovery(new Error('late failure'));
			await expect(firstCall).rejects.toThrow('late failure');

			// Verify the newer cache entry was preserved and not cleared to undefined
			expect(serviceAny.cachedOidcConfiguration).toBe(newerCacheEntry);
		});
	});

	// Exercises the customFetch produced by a real OutboundHttp against a real
	// loopback server. openid-client drives discovery / token / userinfo through
	// this fetch, so proving it performs a genuine HTTP round-trip (the same job
	// the old hand-rolled proxyFetch did) validates the migrated behavior.
	describe('factory customFetch (real HTTP round-trip)', () => {
		let idpServer: LocalServer;
		let realOidcService: OidcService;

		beforeAll(async () => {
			idpServer = await startServer((req, res) => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify({ ok: true, path: req.url }));
			});
		});

		afterAll(async () => await idpServer.close());

		beforeEach(() => {
			idpServer.clear();
			const realOutboundHttp = new OutboundHttp(
				mock<SsrfProtectionService>(),
				mock<SsrfProtectionConfig>({ enabled: true }),
				logger,
			);
			realOidcService = new OidcService(
				settingsRepository,
				authIdentityRepository,
				mock<UrlService>(),
				globalConfig,
				userRepository,
				cipher,
				logger,
				jwtService,
				instanceSettings,
				provisioningService,
				realOutboundHttp,
				personRepository,
				oauthService,
				credentialsRepository,
				eventService,
				resolverRepository,
				workflowRepository,
				graphTokenExchanger,
			);
		});

		it('routes openid-client fetches through a real HTTP socket', async () => {
			let factoryFetch: client.CustomFetch | undefined;
			vi.spyOn(client, 'discovery').mockImplementation(
				async (_server, _clientId, _metadata, _auth, options) => {
					factoryFetch = options?.[client.customFetch];
					return {} as client.Configuration;
				},
			);

			// eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
			await (realOidcService as any).createProxyAwareConfiguration(
				new URL('https://issuer.example.com/.well-known/openid-configuration'),
				'real-client',
				'real-secret',
			);

			expect(factoryFetch).toBeDefined();

			const response = await factoryFetch!(`${idpServer.url}/userinfo`, {
				method: 'GET',
				headers: {},
				body: null,
				redirect: 'manual',
			});
			const body = (await response.json()) as { ok: boolean; path: string };

			expect(idpServer.captured).toEqual(['/userinfo']);
			expect(body).toEqual({ ok: true, path: '/userinfo' });
		});
	});

	describe('generateEndSessionUrl', () => {
		const idToken = 'stored-id-token';

		const setRpInitiatedLogoutEnabled = (enabled: boolean) => {
			// Replace (not mutate) the runtime config so the shared default object
			// isn't polluted across tests. updateConfig would require live discovery.
			const service = oidcService as unknown as { oidcConfig: Record<string, unknown> };
			service.oidcConfig = { ...service.oidcConfig, rpInitiatedLogoutEnabled: enabled };
		};

		it('returns undefined and does not contact the provider when RP-initiated logout is disabled', async () => {
			setRpInitiatedLogoutEnabled(false);
			// @ts-expect-error - getOidcConfiguration is private
			oidcService.getOidcConfiguration = vi.fn();

			const url = await oidcService.generateEndSessionUrl(idToken);

			expect(url).toBeUndefined();
			// @ts-expect-error - getOidcConfiguration is private
			expect(oidcService.getOidcConfiguration).not.toHaveBeenCalled();
		});

		it('returns undefined when the provider does not advertise an end_session_endpoint', async () => {
			setRpInitiatedLogoutEnabled(true);
			// @ts-expect-error - getOidcConfiguration is private
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue({
				serverMetadata: () => ({}),
			} as unknown as client.Configuration);

			const url = await oidcService.generateEndSessionUrl(idToken);

			expect(url).toBeUndefined();
		});

		it('builds the RP-initiated logout URL with the id_token_hint when enabled', async () => {
			setRpInitiatedLogoutEnabled(true);
			// @ts-expect-error - getOidcConfiguration is private
			oidcService.getOidcConfiguration = vi.fn().mockResolvedValue({
				serverMetadata: () => ({ end_session_endpoint: 'https://example.com/logout' }),
			} as unknown as client.Configuration);
			const expectedUrl = new URL('https://example.com/logout?id_token_hint=stored-id-token');
			const buildEndSessionUrl = vi
				.spyOn(client, 'buildEndSessionUrl')
				.mockReturnValue(expectedUrl);

			const url = await oidcService.generateEndSessionUrl(idToken);

			expect(url).toEqual(expectedUrl);
			expect(buildEndSessionUrl).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					id_token_hint: idToken,
					post_logout_redirect_uri: expect.stringMatching(/\/signin$/),
				}),
			);
		});
	});

	const mockAuthCallbackWith = (userInfo: Record<string, unknown>) => {
		oidcService.verifyState = vi.fn().mockReturnValue('valid-state');
		oidcService.verifyNonce = vi.fn().mockReturnValue('valid-nonce');
		// @ts-expect-error - getOidcConfiguration is private and only accessible within class 'OidcService'
		oidcService.getOidcConfiguration = vi.fn().mockResolvedValue(configurationWithUserInfo);
		// @ts-expect-error - applySsoProvisioning is private and only accessible within class 'OidcService'
		oidcService.applySsoProvisioning = vi.fn().mockResolvedValue(undefined);
		vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
			access_token: 'valid-access-token',
			token_type: 'bearer',
			claims: () => ({ sub: 'valid-subject' }),
		} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
		vi.spyOn(client, 'fetchUserInfo').mockResolvedValue(userInfo as any);
	};

	const setEmailVerifiedRequired = () => {
		// Replace (not mutate) the config so the shared default constant is untouched.
		// @ts-expect-error - oidcConfig is private and only accessible within class 'OidcService'
		oidcService.oidcConfig = { ...oidcService.oidcConfig, emailVerifiedRequired: true };
	};

	const login = async () => {
		const callbackUrl = new URL('https://example.com/callback');
		return await oidcService.loginUser(
			callbackUrl,
			oidcService.generateState().signed,
			oidcService.generateNonce().signed,
		);
	};

	it('should reject linking to an existing user when email is not verified', async () => {
		mockAuthCallbackWith({ email_verified: false, email: 'john.doe@test.com' });
		personRepository.findByEmailWithAuthIdentities = vi
			.fn()
			.mockResolvedValue({ email: 'john.doe@test.com' } as any);

		await expect(login()).rejects.toThrow(BadRequestError);
		await expect(login()).rejects.toThrow('Email address is not verified by the identity provider');
		expect(authIdentityRepository.save).not.toHaveBeenCalled();
	});

	it('should reject when email_verified is the string "false" (no boolean coercion bypass)', async () => {
		mockAuthCallbackWith({ email_verified: 'false', email: 'john.doe@test.com' });
		personRepository.findByEmailWithAuthIdentities = vi
			.fn()
			.mockResolvedValue({ email: 'john.doe@test.com' } as any);

		await expect(login()).rejects.toThrow(BadRequestError);
		expect(authIdentityRepository.save).not.toHaveBeenCalled();
	});

	it('should keep the ID token email_verified claim when falling back from a failed userinfo request', async () => {
		mockAuthCallbackWith({});
		vi.mocked(client.authorizationCodeGrant).mockResolvedValue({
			access_token: 'valid-access-token',
			token_type: 'bearer',
			claims: () => ({ sub: 'valid-subject', email: 'john.doe@test.com', email_verified: false }),
		} as unknown as client.TokenEndpointResponse & client.TokenEndpointResponseHelpers);
		vi.mocked(client.fetchUserInfo).mockRejectedValue(new Error('Invalid token'));
		personRepository.findByEmailWithAuthIdentities = vi
			.fn()
			.mockResolvedValue({ email: 'john.doe@test.com' } as any);

		await expect(login()).rejects.toThrow('Email address is not verified by the identity provider');
		expect(authIdentityRepository.save).not.toHaveBeenCalled();
	});

	it('should link to an existing user when email_verified is absent (default, permissive)', async () => {
		mockAuthCallbackWith({ email: 'john.doe@test.com' });
		personRepository.findByEmailWithAuthIdentities = vi
			.fn()
			.mockResolvedValue({ id: 'user-1', email: 'john.doe@test.com' } as any);

		const user = await login();

		expect(user.user.email).toEqual('john.doe@test.com');
		expect(authIdentityRepository.save).toHaveBeenCalled();
	});

	it('should reject when email_verified is absent and enforcement is enabled', async () => {
		setEmailVerifiedRequired();
		mockAuthCallbackWith({ email: 'john.doe@test.com' });
		personRepository.findByEmailWithAuthIdentities = vi
			.fn()
			.mockResolvedValue({ email: 'john.doe@test.com' } as any);

		await expect(login()).rejects.toThrow(BadRequestError);
		expect(authIdentityRepository.save).not.toHaveBeenCalled();
	});

	it('should link when email_verified is true and enforcement is enabled', async () => {
		setEmailVerifiedRequired();
		mockAuthCallbackWith({ email_verified: true, email: 'john.doe@test.com' });
		personRepository.findByEmailWithAuthIdentities = vi
			.fn()
			.mockResolvedValue({ id: 'user-1', email: 'john.doe@test.com' } as any);

		const user = await login();

		expect(user.user.email).toEqual('john.doe@test.com');
		expect(authIdentityRepository.save).toHaveBeenCalled();
	});

	it('should not re-check email_verified for an already-linked identity', async () => {
		// Enforcement on + unverified email, but the identity is already bound by `sub`.
		setEmailVerifiedRequired();
		mockAuthCallbackWith({ email_verified: false, email: 'john.doe@test.com' });
		authIdentityRepository.findOne = vi.fn().mockResolvedValue({
			user: Object.assign(new Person(), { email: 'john.doe@test.com' }),
		} as any);

		const user = await login();

		expect(user.user.email).toEqual('john.doe@test.com');
	});
});
