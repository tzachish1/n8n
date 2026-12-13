import { Logger } from '@n8n/backend-common';
import { EventService } from '@n8n/backend-services';
import { CredentialsRepository, SharedCredentialsRepository } from '@n8n/db';
import {
	CredentialResolver,
	CredentialResolverConfiguration,
	CredentialResolverDataNotFoundError,
	CredentialResolverHandle,
	CredentialResolverValidationError,
	ICredentialResolver,
} from '@n8n/decorators';
import { Cipher } from 'n8n-core';
import { ICredentialContext, ICredentialDataDecryptedObject, jsonParse } from 'n8n-workflow';
import z from 'zod';

import type { ITokenIdentifier } from './identifiers/identifier-interface';
import {
	OAuth2IntrospectionOptionsSchema,
	OAuth2TokenIntrospectionIdentifier,
} from './identifiers/oauth2-introspection-identifier';
import {
	OAuth2JwtClaimIdentifier,
	OAuth2JwtClaimOptionsSchema,
} from './identifiers/oauth2-jwt-claim-identifier';
import {
	OAuth2UserInfoIdentifier,
	OAuth2UserInfoOptionsSchema,
} from './identifiers/oauth2-userinfo-identifier';
import { DynamicCredentialEntryStorage } from './storage/dynamic-credential-entry-storage';
import {
	CredentialResolverFallbackAvailableError,
	markFallbackCredentialData,
} from '../errors/credential-resolver-fallback-available.error';

const OAuthCredentialResolverOptionsSchema = z.discriminatedUnion('validation', [
	OAuth2IntrospectionOptionsSchema,
	OAuth2UserInfoOptionsSchema,
	OAuth2JwtClaimOptionsSchema,
]);

type OAuthCredentialResolverOptions = z.infer<typeof OAuthCredentialResolverOptionsSchema>;

/**
 * OAuth2 credential resolver.
 * Resolves a caller's identity from their access token — via token introspection or
 * the UserInfo endpoint, per the configured validation method — and stores credentials
 * encrypted in the database, keyed by the resolved subject.
 */
@CredentialResolver()
export class OAuthCredentialResolver implements ICredentialResolver {
	constructor(
		private readonly logger: Logger,
		private readonly oAuth2TokenIntrospectionIdentifier: OAuth2TokenIntrospectionIdentifier,
		private readonly oAuth2UserInfoIdentifier: OAuth2UserInfoIdentifier,
		private readonly oAuth2JwtClaimIdentifier: OAuth2JwtClaimIdentifier,
		private readonly storage: DynamicCredentialEntryStorage,
		private readonly cipher: Cipher,
		private readonly credentialsRepository: CredentialsRepository,
		private readonly eventService: EventService,
		private readonly sharedCredentialsRepository: SharedCredentialsRepository,
	) {}

	metadata = {
		name: 'credential-resolver.oauth2-1.0',
		description: 'OAuth2 based credential resolver',
		displayName: 'OAuth2 Resolver',
		options: [
			{
				displayName: 'Metadata URL',
				name: 'metadataUri',
				type: 'string' as const,
				required: true,
				default: '',
				placeholder: 'https://auth.example.com/.well-known/openid-configuration',
				description: 'OAuth2 server metadata endpoint URL',
			},
			{
				displayName: 'Validation Method',
				name: 'validation',
				type: 'options' as const,
				options: [
					{
						name: 'OAuth2 Token Introspection',
						value: 'oauth2-introspection',
						description: 'Validate token via OAuth2 Token Introspection Endpoint',
					},
					{
						name: 'OAuth2 UserInfo Endpoint',
						value: 'oauth2-userinfo',
						description: 'Validate token via OAuth2 UserInfo Endpoint',
					},
					{
						name: 'JWT Claim (Local Verification)',
						value: 'oauth2-jwt-claim',
						description:
							'Verify the JWT signature against the JWKS from the metadata document and read the subject claim locally. For API-audience tokens the provider rejects at UserInfo and cannot introspect. Requires an expected audience.',
					},
				],
				default: 'oauth2-introspection',
				description: 'Validation method to use for token validation',
			},
			{
				displayName: 'Client ID',
				name: 'clientId',
				type: 'string' as const,
				default: '',
				description: 'OAuth2 client ID for introspection',
				displayOptions: {
					hide: {
						validation: ['oauth2-userinfo'],
					},
					show: {
						validation: ['oauth2-introspection'],
					},
				},
			},
			{
				displayName: 'Client Secret',
				name: 'clientSecret',
				type: 'string' as const,
				default: '',
				typeOptions: { password: true },
				description: 'OAuth2 client secret for introspection',
				displayOptions: {
					hide: {
						validation: ['oauth2-userinfo'],
					},
					show: {
						validation: ['oauth2-introspection'],
					},
				},
			},
			{
				displayName: 'Expected Audience',
				name: 'expectedAudience',
				type: 'string' as const,
				default: '',
				placeholder: 'https://api.example.com',
				description:
					'Value the access token must carry in its aud claim, identifying this n8n instance as the intended recipient. Leave empty to skip the check. This is not the Client ID: configure your provider to issue an audience for n8n if it does not already.',
			},
			{
				displayName: 'Subject Claim',
				name: 'subjectClaim',
				type: 'string' as const,
				default: 'sub',
				description: 'Token claim to use as subject identifier',
			},
			{
				displayName: 'Fallback Credential ID',
				name: 'fallbackCredentialId',
				type: 'string' as const,
				default: '',
				placeholder: 'ID of a static credential of the same type',
				description:
					'Static credential (for example a shared service account) used when the caller has no stored per-user credential or presents no valid token, such as machine webhooks or anonymous chats. Leave empty for strict per-user resolution.',
			},
		],
	};

	/**
	 * Retrieves stored credential data for the given identity. When the identity cannot
	 * be resolved, the configured static credential is used instead. When a resolved
	 * identity has no entry, the miss carries the fallback, so the caller can first try
	 * to seed the caller's own entry.
	 * @throws {CredentialResolverFallbackAvailableError} When a resolved identity has no
	 * data and a fallback is configured
	 * @throws {CredentialResolverDataNotFoundError} When no data exists for the key and
	 * no fallback is configured
	 */
	async getSecret(
		credentialId: string,
		context: ICredentialContext,
		handle: CredentialResolverHandle,
	): Promise<ICredentialDataDecryptedObject> {
		const parsedOptions = await this.parseOptions(handle.configuration);
		const { fallbackCredentialId } = parsedOptions;

		let subject: string;
		try {
			subject = await this.resolveIdentifier(context, parsedOptions);
		} catch (identifierError) {
			if (!fallbackCredentialId) throw identifierError;
			try {
				return await this.loadFallback(credentialId, handle.resolverId, fallbackCredentialId, {
					identifierError,
				});
			} catch (fallbackError) {
				// A miss would start a lazy seed for a token that did not validate.
				if (fallbackError instanceof CredentialResolverDataNotFoundError) throw identifierError;
				throw fallbackError;
			}
		}

		const data = await this.storage.getCredentialData(
			credentialId,
			subject,
			handle.resolverId,
			parsedOptions,
		);

		if (data) {
			const plaintext = await this.cipher.decryptV2(data);
			try {
				return jsonParse<ICredentialDataDecryptedObject>(plaintext);
			} catch (error) {
				this.logger.error('Failed to parse decrypted credential data', { error });
				if (!fallbackCredentialId) throw new CredentialResolverDataNotFoundError();
			}
		}

		if (!fallbackCredentialId) {
			throw new CredentialResolverDataNotFoundError();
		}

		throw new CredentialResolverFallbackAvailableError(
			async () =>
				await this.loadFallback(credentialId, handle.resolverId, fallbackCredentialId, {
					subject,
				}),
		);
	}

	/**
	 * Returns the decrypted data of the fallback credential and audits its use.
	 * The fallback must have the type of the requested credential. It must also be
	 * global, or be shared with the project that owns the requested credential.
	 * A fallback that does not meet these conditions surfaces as a regular miss.
	 */
	private async loadFallback(
		credentialId: string,
		resolverId: string,
		fallbackCredentialId: string,
		cause: { subject?: string; identifierError?: unknown },
	): Promise<ICredentialDataDecryptedObject> {
		const logContext = {
			credentialId,
			resolverId,
			fallbackCredentialId,
			identifierError:
				cause.identifierError instanceof Error ? cause.identifierError.message : undefined,
		};

		const [requested, fallback] = await Promise.all([
			this.credentialsRepository.findOneBy({ id: credentialId }),
			this.credentialsRepository.findOneBy({ id: fallbackCredentialId }),
		]);
		if (!requested || !fallback?.data) {
			this.logger.error('OAuth resolver fallback credential not found or empty', logContext);
			throw new CredentialResolverDataNotFoundError();
		}
		if (fallback.type !== requested.type) {
			this.logger.error('OAuth resolver fallback credential has a different type', logContext);
			throw new CredentialResolverDataNotFoundError();
		}
		if (!fallback.isGlobal && !(await this.isSharedWithOwningProject(fallback.id, requested.id))) {
			this.logger.error(
				'OAuth resolver fallback credential is not available to the project of the credential',
				logContext,
			);
			throw new CredentialResolverDataNotFoundError();
		}

		let secret: ICredentialDataDecryptedObject;
		try {
			secret = jsonParse<ICredentialDataDecryptedObject>(
				await this.cipher.decryptV2(fallback.data),
			);
		} catch (error) {
			this.logger.error('Failed to decrypt or parse fallback credential data', {
				...logContext,
				error: error instanceof Error ? error.message : String(error),
			});
			throw new CredentialResolverDataNotFoundError();
		}

		this.eventService.emit('dynamic-credential-fallback-used', {
			credentialId,
			resolverId,
			fallbackCredentialId,
			subject: cause.subject,
		});
		this.logger.debug('OAuth resolver returned fallback credential data', {
			credentialId,
			resolverId,
			fallbackCredentialId,
			hasSubject: cause.subject !== undefined,
		});

		return markFallbackCredentialData(secret, fallbackCredentialId);
	}

	/** Whether the project that owns `credentialId` has access to `fallbackCredentialId`. */
	private async isSharedWithOwningProject(
		fallbackCredentialId: string,
		credentialId: string,
	): Promise<boolean> {
		const project =
			await this.sharedCredentialsRepository.findCredentialOwningProject(credentialId);
		if (!project) return false;
		const accessible = await this.sharedCredentialsRepository.getFilteredAccessibleCredentials(
			[project.id],
			[fallbackCredentialId],
		);
		return accessible.includes(fallbackCredentialId);
	}

	/** Stores credential data for the given identity */
	async setSecret(
		credentialId: string,
		context: ICredentialContext,
		data: ICredentialDataDecryptedObject,
		handle: CredentialResolverHandle,
	): Promise<void> {
		const parsedOptions = await this.parseOptions(handle.configuration);
		const key = await this.resolveIdentifier(context, parsedOptions);

		const encryptedData = await this.cipher.encryptV2(data);

		await this.storage.setCredentialData(
			credentialId,
			key,
			handle.resolverId,
			encryptedData,
			parsedOptions,
		);
	}

	/** Deletes credential data for the given identity. Succeeds silently if not found. */
	async deleteSecret(
		credentialId: string,
		context: ICredentialContext,
		handle: CredentialResolverHandle,
	): Promise<void> {
		const parsedOptions = await this.parseOptions(handle.configuration);
		const key = await this.resolveIdentifier(context, parsedOptions);
		await this.storage.deleteCredentialData(credentialId, key, handle.resolverId, parsedOptions);
	}

	async deleteAllSecrets(handle: CredentialResolverHandle): Promise<void> {
		await this.storage.deleteAllCredentialData(handle);
	}

	private async parseOptions(options: CredentialResolverConfiguration) {
		const result = await OAuthCredentialResolverOptionsSchema.safeParseAsync(options);
		if (result.error) {
			this.logger.error('Invalid options provided to OAuthCredentialResolver', {
				error: result.error,
			});
			throw new CredentialResolverValidationError(
				`Invalid options for OAuthCredentialResolver: ${result.error.message}`,
			);
		}
		return result.data;
	}

	async validateOptions(options: CredentialResolverConfiguration): Promise<void> {
		const [identifier, parsedOptions] = await this.getIdentifier(options);
		await identifier.validateOptions(parsedOptions);
	}

	private async getIdentifier(
		options: CredentialResolverConfiguration,
	): Promise<[ITokenIdentifier, OAuthCredentialResolverOptions]> {
		const parsedOptions = await this.parseOptions(options);
		if (parsedOptions.validation === 'oauth2-introspection') {
			return [this.oAuth2TokenIntrospectionIdentifier, parsedOptions];
		}
		if (parsedOptions.validation === 'oauth2-jwt-claim') {
			return [this.oAuth2JwtClaimIdentifier, parsedOptions];
		}
		return [this.oAuth2UserInfoIdentifier, parsedOptions];
	}

	private async resolveIdentifier(
		context: ICredentialContext,
		options: CredentialResolverConfiguration,
	): Promise<string> {
		const [identifier, parsedOptions] = await this.getIdentifier(options);
		return await identifier.resolve(context, parsedOptions);
	}

	async validateIdentity(
		context: ICredentialContext,
		handle: CredentialResolverHandle,
	): Promise<void> {
		const parsedOptions = await this.parseOptions(handle.configuration);
		await this.resolveIdentifier(context, parsedOptions);
	}
}
