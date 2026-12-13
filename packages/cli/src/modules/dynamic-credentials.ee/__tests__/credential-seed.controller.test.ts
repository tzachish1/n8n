import { Logger } from '@n8n/backend-common';
import { CredentialsFinderService } from '@n8n/backend-services';
import { mockInstance } from '@n8n/backend-test-utils';
import {
	type CredentialsEntity,
	type User,
	type WorkflowEntity,
	WorkflowRepository,
} from '@n8n/db';
import { Container } from '@n8n/di';
import { BadRequestError, NotFoundError } from '@n8n/errors';
import type { Request, Response } from 'express';
import { mock } from 'vitest-mock-extended';

import { CredentialTypes } from '@/credential-types';
import { DynamicCredentialsProxy } from '@/credentials/dynamic-credentials-proxy';
import { EnterpriseCredentialsService } from '@/credentials/credentials.service.ee';
import { CredentialSeedController } from '@/modules/dynamic-credentials.ee/credential-seed.controller';
import { DynamicCredentialResolverRepository } from '@/modules/dynamic-credentials.ee/database/repositories/credential-resolver.repository';
import type { DynamicCredentialResolver } from '@/modules/dynamic-credentials.ee/database/entities/credential-resolver';
import { CredentialStorageError } from '@/modules/dynamic-credentials.ee/errors/credential-storage.error';
import { DynamicCredentialCorsService } from '@/modules/dynamic-credentials.ee/services/dynamic-credential-cors.service';
import { OauthService } from '@/oauth/oauth.service';

vi.mock('../utils', () => ({
	getDynamicCredentialMiddlewares: vi.fn(() => undefined),
}));

describe('CredentialSeedController', () => {
	const enterpriseCredentialsService = mockInstance(EnterpriseCredentialsService);
	const oauthService = mockInstance(OauthService);
	const resolverRepository = mockInstance(DynamicCredentialResolverRepository);
	mockInstance(DynamicCredentialCorsService);
	mockInstance(Logger);
	const credentialsFinderService = mockInstance(CredentialsFinderService);
	const workflowRepository = mockInstance(WorkflowRepository);
	const dynamicCredentialsProxy = mockInstance(DynamicCredentialsProxy);
	const credentialTypes = mockInstance(CredentialTypes);

	const controller = Container.get(CredentialSeedController);

	const fixedTimestamp = 1706750625678;
	vi.useFakeTimers({ shouldAdvanceTime: true });

	const mockResolverEntity: DynamicCredentialResolver = {
		id: 'resolver-123',
		name: 'Entra Resolver',
		type: 'credential-resolver.oauth2-1.0',
		config: 'encrypted-config',
		createdAt: new Date(),
		updatedAt: new Date(),
		generateId: vi.fn(),
		setUpdateDate: vi.fn(),
	};

	const oauth2Credential = mock<CredentialsEntity>({
		id: 'cred-456',
		name: 'Outlook OAuth2',
		type: 'microsoftOutlookOAuth2Api',
		isResolvable: true,
		resolverId: 'resolver-123',
	});

	const sessionUser = mock<User>({ id: 'user-1' });

	const validBody = {
		resolverId: 'resolver-123',
		userAccessToken: 'graph-access-token',
		refreshToken: 'refresh-token',
		scope: 'openid offline_access Mail.ReadWrite',
	};

	const buildReq = (body: unknown, id = 'cred-456'): Request =>
		({ params: { id }, body }) as unknown as Request;

	const buildSessionReq = (body: unknown, id = 'cred-456'): Request =>
		({ params: { id }, body, user: sessionUser }) as unknown as Request;

	const buildRes = (): Response => mock<Response>();

	beforeEach(() => {
		vi.setSystemTime(new Date(fixedTimestamp));
		vi.clearAllMocks();
		dynamicCredentialsProxy.getSystemResolverId.mockReturnValue(null);
		credentialTypes.getParentTypes.mockImplementation((type: string) => {
			if (type === 'microsoftOutlookOAuth2Api' || type === 'hubspotDeveloperApi') {
				return ['oAuth2Api'];
			}
			if (type === 'twitterOAuth1Api') {
				return ['oAuth1Api'];
			}
			return [];
		});
	});

	describe('happy paths', () => {
		it('seeds derived OAuth2 credential types whose name does not contain oauth2', async () => {
			const derivedCredential = mock<CredentialsEntity>({
				id: 'cred-hubspot',
				name: 'HubSpot Developer',
				type: 'hubspotDeveloperApi',
				isResolvable: true,
				resolverId: 'resolver-123',
			});
			credentialsFinderService.findById.mockResolvedValue(derivedCredential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			const result = await controller.seedCredential(
				buildReq(validBody, 'cred-hubspot'),
				buildRes(),
			);

			expect(result).toEqual({ ok: true });
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
		});

		it('seeds with a single Graph-audience token (no identityToken)', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			const result = await controller.seedCredential(buildReq(validBody), buildRes());

			expect(result).toEqual({ ok: true });
			expect(credentialsFinderService.findById).toHaveBeenCalledWith('cred-456', {
				includeSharedProject: true,
			});
			expect(resolverRepository.findOneBy).toHaveBeenCalledWith({ id: 'resolver-123' });
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledTimes(1);
			expect(oauthService.saveDynamicCredential).toHaveBeenCalledWith(
				oauth2Credential,
				{
					oauthTokenData: {
						access_token: 'graph-access-token',
						refresh_token: 'refresh-token',
						token_type: 'Bearer',
						expires_in: 3599,
						scope: 'openid offline_access Mail.ReadWrite',
					},
				},
				'graph-access-token',
				'resolver-123',
				{ source: 'seed', enrolledAt: fixedTimestamp },
			);
		});

		it('uses identityToken (when provided) as the resolver identity', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			const body = {
				...validBody,
				identityToken: 'graph-id-token',
				userAccessToken: 'sharepoint-access-token',
				scope: 'openid offline_access https://acme.sharepoint.com/.default',
			};

			await controller.seedCredential(buildReq(body), buildRes());

			const call = oauthService.saveDynamicCredential.mock.calls[0];
			expect(call[1]).toEqual({
				oauthTokenData: {
					access_token: 'sharepoint-access-token',
					refresh_token: 'refresh-token',
					token_type: 'Bearer',
					expires_in: 3599,
					scope: 'openid offline_access https://acme.sharepoint.com/.default',
				},
			});
			expect(call[2]).toBe('graph-id-token');
		});

		it('merges extraTokenFields into the stored oauthTokenData', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			await controller.seedCredential(
				buildReq({
					...validBody,
					extraTokenFields: { id_token: 'eyJ.id.token', ext_expires_in: 3599 },
				}),
				buildRes(),
			);

			const call = oauthService.saveDynamicCredential.mock.calls[0];
			expect(call[1]).toEqual({
				oauthTokenData: expect.objectContaining({
					access_token: 'graph-access-token',
					id_token: 'eyJ.id.token',
					ext_expires_in: 3599,
				}),
			});
		});

		it('keeps the token fields when extraTokenFields contains the same keys', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			await controller.seedCredential(
				buildReq({
					...validBody,
					extraTokenFields: { access_token: 'other', refresh_token: 'other', token_type: 'Mac' },
				}),
				buildRes(),
			);

			const call = oauthService.saveDynamicCredential.mock.calls[0];
			expect(call[1]).toEqual({
				oauthTokenData: expect.objectContaining({
					access_token: 'graph-access-token',
					refresh_token: 'refresh-token',
					token_type: 'Bearer',
				}),
			});
		});

		it('merges caller-provided metadata on top of source/enrolledAt', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			await controller.seedCredential(
				buildReq({ ...validBody, metadata: { tenantId: 'tenant-abc' } }),
				buildRes(),
			);

			const call = oauthService.saveDynamicCredential.mock.calls[0];
			expect(call[4]).toEqual({
				source: 'seed',
				enrolledAt: fixedTimestamp,
				tenantId: 'tenant-abc',
			});
		});

		it('keeps source and enrolledAt fixed when caller metadata sets them', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			await controller.seedCredential(
				buildReq({ ...validBody, metadata: { source: 'cookie-source', enrolledAt: 1 } }),
				buildRes(),
			);

			const call = oauthService.saveDynamicCredential.mock.calls[0];
			expect(call[4]).toEqual({ source: 'seed', enrolledAt: fixedTimestamp });
		});
	});

	describe('sad paths', () => {
		it('throws BadRequestError on invalid body (missing userAccessToken)', async () => {
			const bad = { resolverId: 'resolver-123', refreshToken: 'refresh-token' };

			const promise = controller.seedCredential(buildReq(bad), buildRes());
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow(/userAccessToken/);
			expect(credentialsFinderService.findById).not.toHaveBeenCalled();
		});

		const expectCredentialNotFound = async (promise: Promise<unknown>) => {
			await expect(promise).rejects.toThrow(NotFoundError);
			await expect(promise).rejects.toThrow(/^Credential not found$/);
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
		};

		it('throws NotFoundError when credential does not exist', async () => {
			credentialsFinderService.findById.mockResolvedValue(null);

			await expectCredentialNotFound(
				controller.seedCredential(buildReq(validBody, 'missing'), buildRes()),
			);
		});

		it('throws the same NotFoundError when credential is not marked as dynamic', async () => {
			credentialsFinderService.findById.mockResolvedValue(
				mock<CredentialsEntity>({
					id: 'cred-456',
					type: 'microsoftOutlookOAuth2Api',
					isResolvable: false,
					resolverId: 'resolver-123',
				}),
			);

			await expectCredentialNotFound(controller.seedCredential(buildReq(validBody), buildRes()));
		});

		it('throws the same NotFoundError when credential is not OAuth2', async () => {
			credentialsFinderService.findById.mockResolvedValue(
				mock<CredentialsEntity>({
					id: 'cred-456',
					type: 'httpBasicAuth',
					isResolvable: true,
					resolverId: 'resolver-123',
				}),
			);

			await expectCredentialNotFound(controller.seedCredential(buildReq(validBody), buildRes()));
		});

		it('throws the same NotFoundError when the credential uses a different resolver', async () => {
			credentialsFinderService.findById.mockResolvedValue(
				mock<CredentialsEntity>({
					id: 'cred-456',
					type: 'microsoftOutlookOAuth2Api',
					isResolvable: true,
					resolverId: 'resolver-other',
				}),
			);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			await expectCredentialNotFound(controller.seedCredential(buildReq(validBody), buildRes()));
		});

		it('throws NotFoundError when the credential resolver does not exist', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(null);

			const promise = controller.seedCredential(buildReq(validBody), buildRes());
			await expect(promise).rejects.toThrow(NotFoundError);
			await expect(promise).rejects.toThrow('Resolver not found');
		});

		it('returns a generic BadRequestError for a CredentialStorageError', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);
			oauthService.saveDynamicCredential.mockRejectedValueOnce(
				new CredentialStorageError('Failed to store dynamic credentials data for "Outlook"'),
			);

			const promise = controller.seedCredential(buildReq(validBody), buildRes());
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow(/^Failed to seed credential$/);
		});

		it('hides unexpected errors behind a generic BadRequestError', async () => {
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);
			oauthService.saveDynamicCredential.mockRejectedValueOnce(new Error('cipher key unavailable'));

			const promise = controller.seedCredential(buildReq(validBody), buildRes());
			await expect(promise).rejects.toThrow(BadRequestError);
			await expect(promise).rejects.toThrow('Failed to seed credential');
		});
	});
	describe('session caller', () => {
		it('loads the credential with the update scope of the session user', async () => {
			credentialsFinderService.findCredentialForUser.mockResolvedValue(oauth2Credential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);

			await expect(
				controller.seedCredential(buildSessionReq(validBody), buildRes()),
			).resolves.toEqual({ ok: true });

			expect(credentialsFinderService.findCredentialForUser).toHaveBeenCalledWith(
				'cred-456',
				sessionUser,
				['credential:update'],
			);
			expect(credentialsFinderService.findById).not.toHaveBeenCalled();
		});

		it('throws the same NotFoundError when the session user cannot update the credential', async () => {
			credentialsFinderService.findCredentialForUser.mockResolvedValue(null);
			credentialsFinderService.findById.mockResolvedValue(oauth2Credential);

			const promise = controller.seedCredential(buildSessionReq(validBody), buildRes());
			await expect(promise).rejects.toThrow(NotFoundError);
			await expect(promise).rejects.toThrow(/^Credential not found$/);
			expect(credentialsFinderService.findById).not.toHaveBeenCalled();
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
		});
	});

	describe('credential without its own resolver', () => {
		const unboundCredential = mock<CredentialsEntity>({
			id: 'cred-456',
			type: 'microsoftOutlookOAuth2Api',
			isResolvable: true,
			resolverId: null,
		});

		const workflowUsing = (credentialId: string) =>
			mock<WorkflowEntity>({
				id: 'wf-1',
				nodes: [
					{
						id: 'node-1',
						name: 'Outlook',
						type: 'n8n-nodes-base.microsoftOutlook',
						typeVersion: 2,
						position: [0, 0],
						parameters: {},
						credentials: { microsoftOutlookOAuth2Api: { id: credentialId, name: 'Outlook' } },
					},
				],
			});

		beforeEach(() => {
			credentialsFinderService.findById.mockResolvedValue(unboundCredential);
			resolverRepository.findOneBy.mockResolvedValue(mockResolverEntity);
		});

		it('accepts the system resolver', async () => {
			dynamicCredentialsProxy.getSystemResolverId.mockReturnValue('resolver-123');

			await expect(controller.seedCredential(buildReq(validBody), buildRes())).resolves.toEqual({
				ok: true,
			});
			expect(workflowRepository.findByCredentialResolverId).not.toHaveBeenCalled();
		});

		it('accepts a resolver set on a workflow that uses the credential', async () => {
			workflowRepository.findByCredentialResolverId.mockResolvedValue([
				{ id: 'wf-1', name: 'Mail' },
			]);
			workflowRepository.findByIds.mockResolvedValue([workflowUsing('cred-456')]);

			await expect(controller.seedCredential(buildReq(validBody), buildRes())).resolves.toEqual({
				ok: true,
			});
			expect(workflowRepository.findByIds).toHaveBeenCalledWith(['wf-1'], {
				fields: ['nodes'],
				relations: ['activeVersion'],
			});
		});

		it('throws the same NotFoundError when no workflow with that resolver uses the credential', async () => {
			workflowRepository.findByCredentialResolverId.mockResolvedValue([
				{ id: 'wf-1', name: 'Mail' },
			]);
			workflowRepository.findByIds.mockResolvedValue([workflowUsing('cred-other')]);

			const promise = controller.seedCredential(buildReq(validBody), buildRes());
			await expect(promise).rejects.toThrow(NotFoundError);
			await expect(promise).rejects.toThrow(/^Credential not found$/);
			expect(oauthService.saveDynamicCredential).not.toHaveBeenCalled();
		});

		it('throws the same NotFoundError when no workflow uses that resolver', async () => {
			workflowRepository.findByCredentialResolverId.mockResolvedValue([]);

			const promise = controller.seedCredential(buildReq(validBody), buildRes());
			await expect(promise).rejects.toThrow(/^Credential not found$/);
			expect(workflowRepository.findByIds).not.toHaveBeenCalled();
		});
	});
});
