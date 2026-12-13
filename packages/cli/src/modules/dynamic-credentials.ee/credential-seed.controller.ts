import { Logger } from '@n8n/backend-common';
import { CredentialsFinderService } from '@n8n/backend-services';
import { Time } from '@n8n/constants';
import { CredentialsEntity, isAuthenticatedRequest, User, WorkflowRepository } from '@n8n/db';
import { Options, Post, RestController } from '@n8n/decorators';
import { Container } from '@n8n/di';
import { BadRequestError, NotFoundError } from '@n8n/errors';
import { Request, Response } from 'express';
import type { ICredentialDataDecryptedObject } from 'n8n-workflow';
import { z } from 'zod';

import { CredentialTypes } from '@/credential-types';
import { DynamicCredentialsProxy } from '@/credentials/dynamic-credentials-proxy';
import { EnterpriseCredentialsService } from '@/credentials/credentials.service.ee';
import { OauthService } from '@/oauth/oauth.service';

import { DynamicCredentialResolverRepository } from './database/repositories/credential-resolver.repository';
import { DynamicCredentialsConfig } from './dynamic-credentials.config';
import { CredentialStorageError } from './errors/credential-storage.error';
import { DynamicCredentialCorsService } from './services/dynamic-credential-cors.service';
import { getDynamicCredentialMiddlewares } from './utils';

const dynamicCredentialsConfig = Container.get(DynamicCredentialsConfig);

export const SeedBodySchema = z
	.object({
		resolverId: z.string().min(1, 'resolverId is required'),
		identityToken: z
			.string()
			.min(1)
			.optional()
			.describe(
				'Token the resolver validates to derive the storage subject. Required when userAccessToken cannot be validated by the resolver (e.g. non-Graph-audience MS tokens). Falls back to userAccessToken when omitted.',
			),
		userAccessToken: z.string().min(1, 'userAccessToken is required'),
		refreshToken: z.string().min(1, 'refreshToken is required'),
		tokenType: z.string().default('Bearer'),
		expiresIn: z.number().int().positive().default(3599),
		scope: z.string().optional(),
		extraTokenFields: z.record(z.string(), z.unknown()).optional(),
		metadata: z.record(z.string(), z.unknown()).optional(),
	})
	.passthrough();

export type SeedBody = z.infer<typeof SeedBodySchema>;

@RestController('/credentials')
export class CredentialSeedController {
	constructor(
		private readonly enterpriseCredentialsService: EnterpriseCredentialsService,
		private readonly oauthService: OauthService,
		private readonly resolverRepository: DynamicCredentialResolverRepository,
		private readonly dynamicCredentialCorsService: DynamicCredentialCorsService,
		private readonly logger: Logger,
		private readonly credentialsFinderService: CredentialsFinderService,
		private readonly workflowRepository: WorkflowRepository,
		private readonly dynamicCredentialsProxy: DynamicCredentialsProxy,
		private readonly credentialTypes: CredentialTypes,
	) {}

	@Options('/:id/seed', { skipAuth: true })
	handlePreflightSeed(req: Request, res: Response): void {
		this.dynamicCredentialCorsService.preflightHandler(req, res, ['post', 'options']);
	}

	@Post('/:id/seed', {
		allowUnauthenticated: true,
		middlewares: getDynamicCredentialMiddlewares(),
		ipRateLimit: {
			limit: dynamicCredentialsConfig.rateLimitAuthorizePerMinute,
			windowMs: 1 * Time.minutes.toMilliseconds,
		},
	})
	async seedCredential(req: Request, res: Response): Promise<{ ok: true }> {
		this.dynamicCredentialCorsService.applyCorsHeadersIfEnabled(req, res, ['post', 'options']);

		const input = this.parseBody(req.body);
		const user = isAuthenticatedRequest(req) ? req.user : undefined;
		const credential = await this.loadSeedableCredential(req.params.id, input.resolverId, user);
		await this.ensureResolverExists(input.resolverId);

		const oauthTokenData: ICredentialDataDecryptedObject = {
			// Extra fields go first so they cannot replace the token fields below.
			...(input.extraTokenFields ?? {}),
			access_token: input.userAccessToken,
			refresh_token: input.refreshToken,
			token_type: input.tokenType,
			expires_in: input.expiresIn,
			...(input.scope ? { scope: input.scope } : {}),
		};

		const resolverIdentity = input.identityToken ?? input.userAccessToken;

		try {
			await this.oauthService.saveDynamicCredential(
				credential,
				{ oauthTokenData },
				resolverIdentity,
				input.resolverId,
				// `source` is pinned after caller metadata so a seeded token can never be
				// classified as an n8n-issued identity by the resolver layer.
				{ ...(input.metadata ?? {}), source: 'seed', enrolledAt: Date.now() },
			);
		} catch (error) {
			this.logger.error('Failed to seed dynamic credential', {
				credentialId: credential.id,
				resolverId: input.resolverId,
				storageError: error instanceof CredentialStorageError,
				error: error instanceof Error ? error.message : String(error),
			});
			throw new BadRequestError('Failed to seed credential');
		}

		this.logger.debug('Dynamic credential seeded', {
			credentialId: credential.id,
			resolverId: input.resolverId,
			split: input.identityToken !== undefined,
		});

		return { ok: true };
	}

	private parseBody(body: unknown): SeedBody {
		const result = SeedBodySchema.safeParse(body);
		if (!result.success) {
			const detail = result.error.issues
				.map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
				.join('; ');
			throw new BadRequestError(`Invalid request body: ${detail}`);
		}
		return result.data;
	}

	/**
	 * Loads a resolvable OAuth2 credential that resolves under `resolverId`. A session
	 * caller must be able to update the credential. Every rejection returns the same
	 * error, so the response does not show which check failed.
	 */
	private async loadSeedableCredential(
		credentialId: string,
		resolverId: string,
		user: User | undefined,
	): Promise<CredentialsEntity> {
		const credential = user
			? await this.credentialsFinderService.findCredentialForUser(credentialId, user, [
					'credential:update',
				])
			: await this.credentialsFinderService.findById(credentialId, {
					includeSharedProject: true,
				});

		const isAuthorizedForServiceCaller =
			user !== undefined || (credential !== null && this.isWithinServiceCallerScope(credential));

		const parentTypes = credential
			? (this.credentialTypes.getParentTypes(credential.type) ?? [])
			: [];
		const isOAuth2Type =
			credential !== null && (credential.type === 'oAuth2Api' || parentTypes.includes('oAuth2Api'));

		const seedable =
			credential !== null &&
			isAuthorizedForServiceCaller &&
			credential.isResolvable &&
			isOAuth2Type &&
			(await this.isBoundToResolver(credential, resolverId));

		if (!credential || !seedable) {
			this.logger.debug('Dynamic credential seed rejected', {
				credentialId,
				resolverId,
				found: credential !== null,
			});
			throw new NotFoundError('Credential not found');
		}

		return credential;
	}

	/**
	 * Enforces operator-configured credential/project allowlists for sessionless
	 * service-token callers when either env var is set.
	 */
	private isWithinServiceCallerScope(credential: CredentialsEntity): boolean {
		const parseList = (raw: string | undefined) =>
			new Set(
				(raw ?? '')
					.split(',')
					.map((v) => v.trim())
					.filter(Boolean),
			);

		const allowedCredentials = parseList(
			process.env.N8N_DYNAMIC_CREDENTIALS_SEED_ALLOWED_CREDENTIALS,
		);
		const allowedProjects = parseList(process.env.N8N_DYNAMIC_CREDENTIALS_SEED_ALLOWED_PROJECTS);

		if (allowedCredentials.size === 0 && allowedProjects.size === 0) return true;
		if (allowedCredentials.has(credential.id)) return true;
		if (
			allowedProjects.size > 0 &&
			(credential.shared ?? []).some((share) => allowedProjects.has(share.projectId))
		) {
			return true;
		}
		return false;
	}

	/**
	 * A credential resolves under its own resolver when it has one. Otherwise it resolves
	 * under the resolver of the workflow that uses it, which is the system resolver when
	 * the workflow sets no resolver.
	 */
	private async isBoundToResolver(
		credential: CredentialsEntity,
		resolverId: string,
	): Promise<boolean> {
		if (credential.resolverId) return credential.resolverId === resolverId;
		if (this.dynamicCredentialsProxy.getSystemResolverId() === resolverId) return true;

		const bound = await this.workflowRepository.findByCredentialResolverId(resolverId);
		if (bound.length === 0) return false;

		const workflows = await this.workflowRepository.findByIds(
			bound.map(({ id }) => id),
			{ fields: ['nodes'], relations: ['activeVersion'] },
		);
		return workflows.some(({ nodes, activeVersion }) =>
			[...(nodes ?? []), ...(activeVersion?.nodes ?? [])].some((node) =>
				Object.values(node.credentials ?? {}).some(({ id }) => id === credential.id),
			),
		);
	}

	private async ensureResolverExists(resolverId: string): Promise<void> {
		const resolverEntity = await this.resolverRepository.findOneBy({ id: resolverId });
		if (!resolverEntity) {
			throw new NotFoundError('Resolver not found');
		}
	}
}
