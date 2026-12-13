import { Logger } from '@n8n/backend-common';
import { AuthenticatedRequest } from '@n8n/db';
import {
	CredentialResolverDataNotFoundError,
	CredentialResolverError,
	type CredentialResolverHandle,
	type ICredentialResolver,
} from '@n8n/decorators';
import { Service } from '@n8n/di';
import type { NextFunction, Response } from 'express';
import { Cipher } from 'n8n-core';
import type {
	ICredentialContext,
	ICredentialDataDecryptedObject,
	IExecutionContext,
	IWorkflowSettings,
} from 'n8n-workflow';
import { jsonParse, toCredentialContext } from 'n8n-workflow';

import { DynamicCredentialsProxy } from '@/credentials/dynamic-credentials-proxy';
import type { ILazySeedProvider } from '@/credentials/lazy-seed-provider.interface';
import { LoadNodesAndCredentials } from '@/load-nodes-and-credentials';
import { StaticAuthService } from '@/services/static-auth-service';

import { carriesN8nIdentity } from '../credential-resolvers/identifiers/n8n-identifier';
import { DynamicCredentialResolverRegistry } from './credential-resolver-registry.service';
import { ResolverConfigExpressionService } from './resolver-config-expression.service';
import { extractSharedFields } from './shared-fields';
import { fingerprintIdentity } from '../utils/identity-fingerprint';
import type {
	CredentialResolutionResult,
	CredentialResolveMetadata,
	ICredentialResolutionProvider,
} from '../../../credentials/credential-resolution-provider.interface';
import { SYSTEM_RESOLVER_ID, SYSTEM_RESOLVER_TYPE } from '../constants';
import { DynamicCredentialResolverRepository } from '../database/repositories/credential-resolver.repository';
import { DynamicCredentialsConfig } from '../dynamic-credentials.config';
import { CredentialResolutionError } from '../errors/credential-resolution.error';
import {
	CredentialResolverFallbackAvailableError,
	getFallbackCredentialId,
} from '../errors/credential-resolver-fallback-available.error';
import { CredentialResolverNotConfiguredError } from '../errors/credential-resolver-not-configured.error';
import { CredentialResolverNotFoundError } from '../errors/credential-resolver-not-found.error';
import { MissingExecutionContextError } from '../errors/missing-execution-context.error';
import { N8nIdentityNotSupportedError } from '../errors/n8n-identity-not-supported.error';

/** Bounds staleness on processes that don't see a resolver update or delete directly. */
const RESOLVER_ENTITY_CACHE_TTL_MS = 60_000;

type CachedResolverEntity = {
	id: string;
	type: string;
	encryptedConfig: string;
	/** Decrypted on first use so decryption failures surface through resolution error handling. */
	parsedConfig?: Record<string, unknown>;
	expiresAt: number;
};

/**
 * Service for resolving credentials dynamically via configured resolvers.
 * Acts as a proxy between CredentialsHelper and the dynamic credentials module.
 */
@Service()
export class DynamicCredentialService implements ICredentialResolutionProvider {
	/** Optional seam registered by the SSO OIDC module; unset keeps upstream miss behaviour. */
	private lazySeedProvider?: ILazySeedProvider;

	/** Process-local on purpose: decrypted resolver config must not reach a shared cache backend. */
	private readonly resolverEntityCache = new Map<string, CachedResolverEntity>();

	private readonly credentialContextMemo = new WeakMap<
		IExecutionContext,
		{ encrypted: string; context: ICredentialContext }
	>();

	constructor(
		private readonly dynamicCredentialConfig: DynamicCredentialsConfig,
		private readonly resolverRegistry: DynamicCredentialResolverRegistry,
		private readonly resolverRepository: DynamicCredentialResolverRepository,
		private readonly loadNodesAndCredentials: LoadNodesAndCredentials,
		private readonly cipher: Cipher,
		private readonly logger: Logger,
		private readonly expressionService: ResolverConfigExpressionService,
		private readonly dynamicCredentialsProxy: DynamicCredentialsProxy,
	) {}

	setLazySeedProvider(provider: ILazySeedProvider | undefined) {
		this.lazySeedProvider = provider;
	}

	/** Drops the cached resolver so the next resolution reads the current row. */
	invalidateResolverEntityCache(resolverId: string) {
		this.resolverEntityCache.delete(resolverId);
	}

	private async loadResolverEntity(resolverId: string): Promise<CachedResolverEntity | undefined> {
		const cached = this.resolverEntityCache.get(resolverId);
		if (cached && cached.expiresAt > Date.now()) {
			return cached;
		}

		const entity = await this.resolverRepository.findOneBy({ id: resolverId });
		if (!entity) {
			this.resolverEntityCache.delete(resolverId);
			return undefined;
		}

		const loaded: CachedResolverEntity = {
			id: entity.id,
			type: entity.type,
			encryptedConfig: entity.config,
			expiresAt: Date.now() + RESOLVER_ENTITY_CACHE_TTL_MS,
		};
		this.resolverEntityCache.set(resolverId, loaded);
		return loaded;
	}

	private async parseResolverConfig(resolverEntity: CachedResolverEntity) {
		resolverEntity.parsedConfig ??= jsonParse<Record<string, unknown>>(
			await this.cipher.decryptV2(resolverEntity.encryptedConfig),
		);
		return resolverEntity.parsedConfig;
	}

	/**
	 * Resolves credentials dynamically if configured, otherwise returns static data.
	 * Handles fallback logic based on credential configuration.
	 *
	 * @param credentialsResolveMetadata The credential resolve metadata
	 * @param staticData The decrypted static credential data
	 * @param additionalData Additional workflow execution data for context and settings
	 * @returns Resolved credential data (either dynamic or static)
	 * @throws {CredentialResolutionError} If resolution fails and fallback is not allowed
	 */
	async resolveIfNeeded(
		credentialsResolveMetadata: CredentialResolveMetadata,
		staticData: ICredentialDataDecryptedObject,
		executionContext?: IExecutionContext,
		workflowSettings?: IWorkflowSettings,
		executionId?: string,
	): Promise<CredentialResolutionResult> {
		// Determine which resolver ID to use: credential's own resolver or workflow's fallback
		// (explicit workflow override, or the seeded system resolver looked up via the proxy).
		const resolverId =
			credentialsResolveMetadata.resolverId ??
			this.dynamicCredentialsProxy.getEffectiveResolverId(workflowSettings);

		// Not resolvable - return static credentials
		if (!credentialsResolveMetadata.isResolvable) {
			return { data: staticData, isDynamic: false };
		}

		if (!resolverId) {
			return this.handleResolverNotConfigured(credentialsResolveMetadata);
		}

		const resolverEntity = await this.loadResolverEntity(resolverId);

		if (!resolverEntity) {
			return this.handleResolverNotFound(credentialsResolveMetadata, resolverId);
		}

		// Get resolver instance from registry
		const resolver = this.resolverRegistry.getResolverByTypename(resolverEntity.type);

		if (!resolver) {
			return this.handleResolverNotFound(credentialsResolveMetadata, resolverId);
		}

		// Build credential context from execution context
		const credentialContext = await this.buildCredentialContext(executionContext);

		if (!credentialContext) {
			return this.handleMissingContext(credentialsResolveMetadata);
		}

		if (carriesN8nIdentity(credentialContext) && !resolver.resolveOwningUserId) {
			// The identity is an n8n session token and this resolver keys on an external
			// subject, so it would hand that token to the external provider it validates
			// against (its identifier reads `context.identity` as its own token). Refuse
			// instead of leaking it on a request that cannot succeed anyway.
			this.logger.debug('Refused to resolve external-subject credential with n8n identity', {
				credentialId: credentialsResolveMetadata.id,
				credentialName: credentialsResolveMetadata.name,
				resolverId,
				resolverType: resolverEntity.type,
			});
			throw new N8nIdentityNotSupportedError(credentialsResolveMetadata.name);
		}

		try {
			const credentialType = this.loadNodesAndCredentials.getCredential(
				credentialsResolveMetadata.type,
			);

			const sharedFields = extractSharedFields(credentialType.type);

			const parsedConfig = await this.parseResolverConfig(resolverEntity);

			// Resolve expressions in resolver configuration using global data only. Not cached,
			// since expressions may read values that change at runtime.
			const resolverConfig = await this.expressionService.resolve(parsedConfig);

			const handle = {
				resolverId: resolverEntity.id,
				resolverName: resolverEntity.type,
				configuration: resolverConfig,
			};

			// Attempt dynamic resolution
			const dynamicData = await this.invokeResolverWithLazySeed(
				resolver,
				credentialsResolveMetadata,
				credentialContext,
				handle,
				executionId,
			);

			this.logger.debug('Successfully resolved dynamic credentials', {
				credentialId: credentialsResolveMetadata.id,
				resolverId,
				resolverSource: credentialsResolveMetadata.resolverId ? 'credential' : 'workflow',
				identityFingerprint: fingerprintIdentity(credentialContext.identity),
			});

			const fallbackCredentialId = getFallbackCredentialId(dynamicData);

			// Remove shared fields from per-user dynamic data to avoid conflicts with
			// static app config. Keep them for fallback credentials so token refresh
			// uses the fallback credential's own client configuration.
			if (!fallbackCredentialId) {
				for (const field of sharedFields) {
					if (field in dynamicData) {
						delete dynamicData[field];
					}
				}
			}

			// Capture the n8n user the credentials resolved to (only resolvers
			// keyed on n8n identities implement this). Best-effort: a failure to
			// resolve the owning user must not fail credential resolution — the
			// execution simply stays unattributed (redacted for everyone).
			let resolvedUserId: string | undefined;
			try {
				resolvedUserId = await resolver.resolveOwningUserId?.(
					credentialContext,
					handle,
					executionId,
				);
			} catch (error) {
				this.logger.debug('Could not resolve owning user for dynamic credentials', {
					credentialId: credentialsResolveMetadata.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}

			// Adds and override static data with dynamically resolved data
			return {
				data: { ...staticData, ...dynamicData },
				isDynamic: true,
				resolvedUserId,
				...(fallbackCredentialId ? { fallbackCredentialId } : {}),
			};
		} catch (error) {
			return this.handleResolutionError(
				credentialsResolveMetadata,
				error,
				resolverEntity.id,
				resolverEntity.type,
			);
		}
	}

	getSystemResolverId(): string {
		return SYSTEM_RESOLVER_ID;
	}

	/**
	 * Resolves the n8n user a pending authorization link should be bound to, when
	 * the resolver maps its context to an n8n user (`resolveOwningUserId`).
	 *
	 * - `unbound`: resolver doesn't map to an n8n user (external-subject resolvers
	 *   like Slack / OAuth introspection) — the link stays unbound and works as today.
	 * - `bound`: resolver named a user — bind the link to it.
	 * - `unresolved`: resolver implements the mapping but threw or returned nothing —
	 *   callers fail closed rather than issue an unbindable link.
	 *
	 * Self-contained (reuses the resolver-loading idiom of `resolveIfNeeded` without
	 * touching that hot path).
	 */
	async resolveOwningUserIdForAuthorization(
		credentialContext: ICredentialContext,
		resolverId: string,
	): Promise<
		{ status: 'unbound' } | { status: 'bound'; userId: string } | { status: 'unresolved' }
	> {
		const resolverEntity = await this.resolverRepository.findOneBy({ id: resolverId });
		const resolver =
			resolverEntity && this.resolverRegistry.getResolverByTypename(resolverEntity.type);
		if (!resolverEntity || !resolver?.resolveOwningUserId) {
			return { status: 'unbound' };
		}

		try {
			const parsedConfig = jsonParse<Record<string, unknown>>(
				await this.cipher.decryptV2(resolverEntity.config),
			);
			const resolverConfig = await this.expressionService.resolve(parsedConfig);
			const userId = await resolver.resolveOwningUserId(credentialContext, {
				resolverId: resolverEntity.id,
				resolverName: resolverEntity.type,
				configuration: resolverConfig,
			});
			return userId ? { status: 'bound', userId } : { status: 'unresolved' };
		} catch {
			return { status: 'unresolved' };
		}
	}

	/**
	 * Calls `getSecret`, and on `CredentialResolverDataNotFoundError` lets the registered
	 * lazy-seed provider seed once before retrying exactly once. Every other path
	 * rethrows the miss, so a misbehaving provider cannot loop the resolver. A miss
	 * that carries a fallback credential loads it only after the seed attempt, so a
	 * caller who can be seeded gets their own credential.
	 */
	private async invokeResolverWithLazySeed(
		resolver: ICredentialResolver,
		credentialsResolveMetadata: CredentialResolveMetadata,
		credentialContext: ICredentialContext,
		handle: CredentialResolverHandle,
		executionId?: string,
	): Promise<ICredentialDataDecryptedObject> {
		const invoke = async () =>
			await resolver.getSecret(
				credentialsResolveMetadata.id,
				credentialContext,
				handle,
				executionId,
			);

		let miss: CredentialResolverDataNotFoundError;
		try {
			return await invoke();
		} catch (error) {
			if (!(error instanceof CredentialResolverDataNotFoundError)) throw error;
			miss = error;
		}

		if (await this.tryLazySeed(credentialsResolveMetadata, credentialContext, handle)) {
			this.logger.debug('Lazy-seed succeeded; retrying resolver once', {
				credentialId: credentialsResolveMetadata.id,
				resolverId: handle.resolverId,
			});
			try {
				return await invoke();
			} catch (retryError) {
				if (!(retryError instanceof CredentialResolverDataNotFoundError)) throw retryError;
				miss = retryError;
			}
		}

		if (miss instanceof CredentialResolverFallbackAvailableError) return await miss.loadFallback();
		throw miss;
	}

	/**
	 * Lets the registered lazy-seed provider seed the caller's entry once.
	 * @returns Whether the provider seeded an entry. A provider that throws did not.
	 */
	private async tryLazySeed(
		credentialsResolveMetadata: CredentialResolveMetadata,
		credentialContext: ICredentialContext,
		handle: CredentialResolverHandle,
	): Promise<boolean> {
		const provider = this.lazySeedProvider;
		if (!provider) return false;

		const request = {
			context: credentialContext,
			credentialsResolveMetadata,
			resolverId: handle.resolverId,
		};
		if (!provider.isEnabled() || !provider.isCandidate(request)) return false;

		try {
			const { seeded } = await provider.tryLazySeed(request);
			return seeded;
		} catch (seedError) {
			this.logger.warn('Lazy-seed provider threw; surfacing original resolver miss', {
				credentialId: credentialsResolveMetadata.id,
				resolverId: handle.resolverId,
				error: seedError instanceof Error ? seedError.message : String(seedError),
			});
			return false;
		}
	}

	/**
	 * Builds credential context from execution context by decrypting the credentials field.
	 * Memoized per execution so a run touching many credentials decrypts its identity once.
	 */
	private async buildCredentialContext(executionContext: IExecutionContext | undefined) {
		if (!executionContext?.credentials) {
			return undefined;
		}

		const encrypted = executionContext.credentials;
		const memoized = this.credentialContextMemo.get(executionContext);
		if (memoized?.encrypted === encrypted) {
			return memoized.context;
		}

		try {
			const context = toCredentialContext(await this.cipher.decryptV2(encrypted));
			this.credentialContextMemo.set(executionContext, { encrypted, context });
			return context;
		} catch (error) {
			this.logger.error('Failed to decrypt credential context from execution context', {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/**
	 * Throws when resolution fails inside getSecret().
	 * - CredentialResolverDataNotFoundError from the n8n private-credential resolver
	 *   → user-facing "you haven't connected" message. This resolver maps the
	 *     credential context to an n8n user identity, so a missing row means the
	 *     current user simply hasn't connected the credential yet — actionable
	 *     regardless of how the run was triggered (editor, chat-hub, etc.).
	 * - CredentialResolutionError subtypes (e.g. IdentifierValidationError)
	 *   → rethrown with credential name prepended to the message
	 * - CredentialResolverDataNotFoundError from external-identity resolvers
	 *   (e.g. Slack) → rethrown with credential name prepended (generic message,
	 *   since the missing connection isn't tied to the n8n user).
	 * - Anything else → generic CredentialResolutionError (no internal detail surfaced)
	 */
	private handleResolutionError(
		credentialsResolveMetadata: CredentialResolveMetadata,
		error: unknown,
		resolverId: string,
		resolverType: string,
	): never {
		this.logger.debug('Dynamic credential resolution failed', {
			credentialId: credentialsResolveMetadata.id,
			credentialName: credentialsResolveMetadata.name,
			resolverId,
			resolverSource: credentialsResolveMetadata.resolverId ? 'credential' : 'workflow',
			error: error instanceof Error ? error.message : String(error),
		});

		if (
			error instanceof CredentialResolverDataNotFoundError &&
			resolverType === SYSTEM_RESOLVER_TYPE
		) {
			// TODO(M14): emit `private_credential.resolution_failed_missing_connection`
			// via EventService once the relay event is defined in RelayEventMap.
			throw new CredentialResolutionError(
				`'${credentialsResolveMetadata.name}' end-user credential is not connected for you. Connect yours to execute this workflow manually.`,
				{ cause: error },
			);
		}

		// Known errors from both the CLI and resolver SDK layers.
		// User-facing, safe to propagate details.
		if (error instanceof CredentialResolutionError || error instanceof CredentialResolverError) {
			throw new CredentialResolutionError(
				`Failed to resolve dynamic credentials for "${credentialsResolveMetadata.name}": ${error.message}`,
				{ cause: error },
			);
		}

		// Internal errors (network, crypto, DB, config validation) must not leak details to the user.
		throw new CredentialResolutionError(
			`Failed to resolve dynamic credentials for "${credentialsResolveMetadata.name}"`,
			{ cause: error },
		);
	}

	/**
	 * Throws when the credential is resolvable but no resolver ID is configured
	 * on the credential or the workflow settings.
	 */
	private handleResolverNotConfigured(
		credentialsResolveMetadata: CredentialResolveMetadata,
	): never {
		this.logger.debug('No resolver configured for dynamic credential', {
			credentialId: credentialsResolveMetadata.id,
			credentialName: credentialsResolveMetadata.name,
		});

		throw new CredentialResolverNotConfiguredError(credentialsResolveMetadata.name);
	}

	/**
	 * Throws when a resolver ID is set but the entity no longer exists in the DB
	 * or the resolver type is not registered.
	 */
	private handleResolverNotFound(
		credentialsResolveMetadata: CredentialResolveMetadata,
		resolverId: string,
	): never {
		this.logger.debug('Resolver not found for dynamic credential', {
			credentialId: credentialsResolveMetadata.id,
			credentialName: credentialsResolveMetadata.name,
			resolverId,
			resolverSource: credentialsResolveMetadata.resolverId ? 'credential' : 'workflow',
		});

		throw new CredentialResolverNotFoundError(credentialsResolveMetadata.name, resolverId);
	}

	/**
	 * Throws when no execution context (or credentials field within it) is available.
	 */
	private handleMissingContext(credentialsResolveMetadata: CredentialResolveMetadata): never {
		this.logger.debug('No execution context available for dynamic credential', {
			credentialId: credentialsResolveMetadata.id,
			credentialName: credentialsResolveMetadata.name,
		});

		throw new MissingExecutionContextError();
	}

	/**
	 * Returns middleware for authenticating dynamic credentials endpoints.
	 * Uses static token from configuration.
	 */
	getDynamicCredentialsEndpointsMiddleware() {
		const { endpointAuthToken } = this.dynamicCredentialConfig;
		if (!endpointAuthToken?.trim()) {
			return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
				// If a user was authenticated for this request, we allow access irrelevant of the static authentication
				if (req.user) {
					return next();
				}
				this.logger.error(
					'Dynamic credentials external endpoints require an endpoint auth token. Please set the N8N_DYNAMIC_CREDENTIALS_ENDPOINT_AUTH_TOKEN environment variable to enable access.',
				);
				res.status(500).json({
					message: 'Dynamic credentials configuration is invalid. Check server logs for details.',
				});
				return;
			};
		}

		const staticAuthMiddlware = StaticAuthService.getStaticAuthMiddleware(
			endpointAuthToken,
			'x-authorization',
		)!;

		return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
			// If a user was authenticated for this request, we allow access irrelevant of the static authentication
			if (req.user) {
				return next();
			}
			return staticAuthMiddlware(req, res, next);
		};
	}
}
