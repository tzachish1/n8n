import type { Logger } from '@n8n/backend-common';
import type { EventService } from '@n8n/backend-services';
import type {
	CredentialsEntity,
	CredentialsRepository,
	Project,
	SharedCredentialsRepository,
} from '@n8n/db';
import { CredentialResolverDataNotFoundError } from '@n8n/decorators';
import type { Cipher } from 'n8n-core';
import type { Mocked } from 'vitest';

import { CredentialResolverFallbackAvailableError } from '../../errors/credential-resolver-fallback-available.error';
import { testCredentialResolverContract, testHelpers } from './resolver-contract-tests';
import type { OAuth2TokenIntrospectionIdentifier } from '../identifiers/oauth2-introspection-identifier';
import type { OAuth2JwtClaimIdentifier } from '../identifiers/oauth2-jwt-claim-identifier';
import type { OAuth2UserInfoIdentifier } from '../identifiers/oauth2-userinfo-identifier';
import { OAuthCredentialResolver } from '../oauth-credential-resolver';
import type { DynamicCredentialEntryStorage } from '../storage/dynamic-credential-entry-storage';

describe('OAuthCredentialResolver', () => {
	let mockLogger: Mocked<Logger>;
	let mockIdentifier: Mocked<OAuth2TokenIntrospectionIdentifier>;
	let mockIdentifierUserInfo: Mocked<OAuth2UserInfoIdentifier>;
	let mockIdentifierJwtClaim: Mocked<OAuth2JwtClaimIdentifier>;
	let mockStorage: Mocked<DynamicCredentialEntryStorage>;
	let mockCipher: Mocked<Cipher>;
	let mockCredentialsRepository: Mocked<CredentialsRepository>;
	let mockEventService: Mocked<EventService>;
	let mockSharedCredentialsRepository: Mocked<SharedCredentialsRepository>;

	const validOptions = {
		metadataUri: 'https://auth.example.com/.well-known/openid-configuration',
		clientId: 'test-client-id',
		clientSecret: 'test-client-secret',
		subjectClaim: 'sub',
		validation: 'oauth2-introspection',
	};

	beforeEach(() => {
		mockLogger = {
			debug: vi.fn(),
			info: vi.fn(),
			warn: vi.fn(),
			error: vi.fn(),
		} as unknown as Mocked<Logger>;

		mockIdentifier = {
			resolve: vi.fn(),
			validateOptions: vi.fn(),
		} as unknown as Mocked<OAuth2TokenIntrospectionIdentifier>;

		mockIdentifierUserInfo = {
			resolve: vi.fn(),
			validateOptions: vi.fn(),
		} as unknown as Mocked<OAuth2UserInfoIdentifier>;

		mockIdentifierJwtClaim = {
			resolve: vi.fn(),
			validateOptions: vi.fn(),
		} as unknown as Mocked<OAuth2JwtClaimIdentifier>;

		mockStorage = {
			getCredentialData: vi.fn(),
			setCredentialData: vi.fn(),
			deleteCredentialData: vi.fn(),
		} as unknown as Mocked<DynamicCredentialEntryStorage>;

		mockCipher = {
			encrypt: vi.fn(),
			decrypt: vi.fn(),
			encryptV2: vi.fn(),
			decryptV2: vi.fn(),
		} as unknown as Mocked<Cipher>;

		mockCredentialsRepository = {
			findOneBy: vi.fn(),
		} as unknown as Mocked<CredentialsRepository>;

		mockEventService = {
			emit: vi.fn(),
		} as unknown as Mocked<EventService>;

		mockSharedCredentialsRepository = {
			findCredentialOwningProject: vi.fn(),
			getFilteredAccessibleCredentials: vi.fn(),
		} as unknown as Mocked<SharedCredentialsRepository>;
	});

	// Run the standard contract tests
	testCredentialResolverContract({
		createResolver: () => {
			// Create an in-memory storage for contract tests
			const storage = new Map<string, string>();

			// Reset mocks with stateful implementations
			// Make identifier return different subjects for different identities
			mockIdentifier.resolve.mockImplementation(async (context) => {
				return `subject-${context.identity}`;
			});
			mockIdentifier.validateOptions.mockResolvedValue(undefined);

			mockStorage.getCredentialData.mockImplementation(
				async (credentialId, subjectId, resolverId) => {
					const key = `${credentialId}:${subjectId}:${resolverId}`;
					return storage.get(key) ?? null;
				},
			);

			mockStorage.setCredentialData.mockImplementation(
				async (credentialId, subjectId, resolverId, data) => {
					const key = `${credentialId}:${subjectId}:${resolverId}`;
					storage.set(key, data);
				},
			);

			mockStorage.deleteCredentialData.mockImplementation(
				async (credentialId, subjectId, resolverId) => {
					const key = `${credentialId}:${subjectId}:${resolverId}`;
					storage.delete(key);
				},
			);

			mockCipher.encryptV2.mockImplementation(async (data) => JSON.stringify(data));
			mockCipher.decryptV2.mockImplementation(async (data) => data);

			return new OAuthCredentialResolver(
				mockLogger,
				mockIdentifier,
				mockIdentifierUserInfo,
				mockIdentifierJwtClaim,
				mockStorage,
				mockCipher,
				mockCredentialsRepository,
				mockEventService,
				mockSharedCredentialsRepository,
			);
		},
		validationTests: {
			validOptions: [
				['complete OAuth config', validOptions],
				['with custom subject claim', { ...validOptions, subjectClaim: 'email' }],
				[
					'minimal config (subjectClaim defaults to "sub")',
					{
						metadataUri: validOptions.metadataUri,
						clientId: validOptions.clientId,
						clientSecret: validOptions.clientSecret,
						validation: 'oauth2-introspection',
					},
				],
				[
					'alternative validation',
					{
						metadataUri: validOptions.metadataUri,
						clientId: validOptions.clientId,
						clientSecret: validOptions.clientSecret,
						validation: 'oauth2-userinfo',
					},
				],
			],
			invalidOptions: [
				['missing metadataUri', { clientId: 'x', clientSecret: 'y' }],
				['missing clientId', { metadataUri: validOptions.metadataUri, clientSecret: 'y' }],
				['missing clientSecret', { metadataUri: validOptions.metadataUri, clientId: 'x' }],
				[
					'invalid metadataUri (not a URL)',
					{ metadataUri: 'not-a-url', clientId: 'x', clientSecret: 'y' },
				],
			],
		},
	});

	// OAuth-specific behavior tests
	describe('OAuth-specific behavior', () => {
		let resolver: OAuthCredentialResolver;

		beforeEach(() => {
			mockIdentifier.resolve.mockResolvedValue('oauth-subject-123');
			mockIdentifier.validateOptions.mockResolvedValue(undefined);
			resolver = new OAuthCredentialResolver(
				mockLogger,
				mockIdentifier,
				mockIdentifierUserInfo,
				mockIdentifierJwtClaim,
				mockStorage,
				mockCipher,
				mockCredentialsRepository,
				mockEventService,
				mockSharedCredentialsRepository,
			);
		});

		describe('getSecret', () => {
			it('should use identifier to resolve subject from token', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const handle = testHelpers.createHandle(validOptions);

				mockStorage.getCredentialData.mockResolvedValue('encrypted-credential-data');
				mockCipher.decryptV2.mockResolvedValue('{"apiKey":"decrypted-key"}');

				await resolver.getSecret(credentialId, context, handle);

				expect(mockIdentifier.resolve).toHaveBeenCalledWith(context, validOptions);
			});

			it('should decrypt data retrieved from storage', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const handle = testHelpers.createHandle(validOptions);

				mockStorage.getCredentialData.mockResolvedValue('encrypted-data-from-db');
				mockCipher.decryptV2.mockResolvedValue('{"apiKey":"secret-key-123"}');

				const result = await resolver.getSecret(credentialId, context, handle);

				expect(mockCipher.decryptV2).toHaveBeenCalledWith('encrypted-data-from-db');
				expect(result).toEqual({ apiKey: 'secret-key-123' });
			});

			it('should throw when decrypted data is not valid JSON', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const handle = testHelpers.createHandle(validOptions);

				mockStorage.getCredentialData.mockResolvedValue('encrypted-data');
				mockCipher.decryptV2.mockResolvedValue('invalid-json{{{');

				await expect(resolver.getSecret(credentialId, context, handle)).rejects.toThrow();
				expect(mockLogger.error).toHaveBeenCalledWith(
					'Failed to parse decrypted credential data',
					expect.any(Object),
				);
			});
		});

		describe('setSecret', () => {
			it('should encrypt data before storing', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const data = testHelpers.createCredentialData({ apiKey: 'new-key' });
				const handle = testHelpers.createHandle(validOptions);

				mockCipher.encryptV2.mockResolvedValue('encrypted-new-data');

				await resolver.setSecret(credentialId, context, data, handle);

				expect(mockCipher.encryptV2).toHaveBeenCalledWith(data);
				expect(mockStorage.setCredentialData).toHaveBeenCalledWith(
					credentialId,
					'oauth-subject-123',
					handle.resolverId,
					'encrypted-new-data',
					validOptions,
				);
			});

			it('should use resolved subject as storage key', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const data = testHelpers.createCredentialData();
				const handle = testHelpers.createHandle(validOptions);

				mockIdentifier.resolve.mockResolvedValue('resolved-subject-456');
				mockCipher.encryptV2.mockResolvedValue('encrypted-data');

				await resolver.setSecret(credentialId, context, data, handle);

				expect(mockStorage.setCredentialData).toHaveBeenCalledWith(
					credentialId,
					'resolved-subject-456',
					handle.resolverId,
					'encrypted-data',
					validOptions,
				);
			});
		});

		describe('deleteSecret', () => {
			it('should use resolved subject for deletion', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const handle = testHelpers.createHandle(validOptions);

				mockIdentifier.resolve.mockResolvedValue('subject-to-delete');

				await resolver.deleteSecret(credentialId, context, handle);

				expect(mockIdentifier.resolve).toHaveBeenCalledWith(context, validOptions);
				expect(mockStorage.deleteCredentialData).toHaveBeenCalledWith(
					credentialId,
					'subject-to-delete',
					handle.resolverId,
					validOptions,
				);
			});
		});

		describe('validateOptions', () => {
			it('should delegate validation to identifier', async () => {
				await resolver.validateOptions(validOptions);

				expect(mockIdentifier.validateOptions).toHaveBeenCalledWith(validOptions);
			});

			it('should throw when identifier validation fails', async () => {
				mockIdentifier.validateOptions.mockRejectedValue(new Error('Invalid metadata'));

				await expect(resolver.validateOptions(validOptions)).rejects.toThrow('Invalid metadata');
			});
		});

		describe('isolation with different tokens', () => {
			it('should store credentials for different tokens separately', async () => {
				const credentialId = 'cred-123';
				const token1 = 'token-user-1';
				const token2 = 'token-user-2';
				const handle = testHelpers.createHandle(validOptions);

				// Mock identifier to return different subjects for different tokens
				mockIdentifier.resolve.mockImplementation(async (context) => {
					if (context.identity === token1) return 'subject-1';
					if (context.identity === token2) return 'subject-2';
					return 'unknown';
				});

				const data1 = testHelpers.createCredentialData({ apiKey: 'key-1' });
				const data2 = testHelpers.createCredentialData({ apiKey: 'key-2' });

				mockCipher.encryptV2.mockResolvedValue('encrypted');

				await resolver.setSecret(credentialId, testHelpers.createContext(token1), data1, handle);
				await resolver.setSecret(credentialId, testHelpers.createContext(token2), data2, handle);

				// Verify both were stored with different subjects
				expect(mockStorage.setCredentialData).toHaveBeenCalledWith(
					credentialId,
					'subject-1',
					handle.resolverId,
					'encrypted',
					validOptions,
				);
				expect(mockStorage.setCredentialData).toHaveBeenCalledWith(
					credentialId,
					'subject-2',
					handle.resolverId,
					'encrypted',
					validOptions,
				);
			});
		});

		describe('option parsing', () => {
			it('should accept a blank expectedAudience from the resolver form', async () => {
				// The form sends every rendered property, so an untouched optional field
				// arrives as '' and must read as "not configured" rather than invalid.
				await expect(
					resolver.validateOptions({
						metadataUri: 'https://auth.example.com/.well-known/openid-configuration',
						validation: 'oauth2-introspection',
						clientId: 'test-client',
						clientSecret: 'test-secret',
						subjectClaim: 'sub',
						expectedAudience: '',
					}),
				).resolves.toBeUndefined();
			});

			it('should treat a blank fallbackCredentialId from the resolver form as strict mode', async () => {
				mockStorage.getCredentialData.mockResolvedValue(null);

				await expect(
					resolver.getSecret(
						'cred-1',
						testHelpers.createContext('access-token-xyz'),
						testHelpers.createHandle({ ...validOptions, fallbackCredentialId: '  ' }),
					),
				).rejects.toThrow(CredentialResolverDataNotFoundError);
				expect(mockCredentialsRepository.findOneBy).not.toHaveBeenCalled();
			});
		});

		describe('fallback credential', () => {
			const fallbackCredentialId = 'fallback-cred-id';
			const optionsWithFallback = { ...validOptions, fallbackCredentialId };
			const requestedRow = {
				id: 'cred-1',
				type: 'oAuth2Api',
				data: 'encrypted-requested',
			} as CredentialsEntity;
			const fallbackRow = {
				id: fallbackCredentialId,
				type: 'oAuth2Api',
				data: 'encrypted-fallback',
				isGlobal: false,
			} as CredentialsEntity;

			const arrangeRows = (fallback: CredentialsEntity | null = fallbackRow) => {
				mockCredentialsRepository.findOneBy.mockImplementation((async (where: { id: string }) => {
					if (where.id === requestedRow.id) return requestedRow;
					if (where.id === fallbackCredentialId) return fallback;
					return null;
				}) as unknown as CredentialsRepository['findOneBy']);
			};

			const getMiss = async (options: Record<string, unknown> = optionsWithFallback) => {
				const error: unknown = await resolver
					.getSecret(
						'cred-1',
						testHelpers.createContext('user-jwt'),
						testHelpers.createHandle(options),
					)
					.catch((e: unknown) => e);
				expect(error).toBeInstanceOf(CredentialResolverFallbackAvailableError);
				return error as CredentialResolverFallbackAvailableError;
			};

			beforeEach(() => {
				mockSharedCredentialsRepository.findCredentialOwningProject.mockResolvedValue({
					id: 'project-1',
				} as Project);
				mockSharedCredentialsRepository.getFilteredAccessibleCredentials.mockResolvedValue([
					fallbackCredentialId,
				]);
			});

			it('should return per-user data without touching the fallback on a hit', async () => {
				mockStorage.getCredentialData.mockResolvedValue('encrypted-user-data');
				mockCipher.decryptV2.mockResolvedValue('{"accessToken":"user-token"}');

				const result = await resolver.getSecret(
					'cred-1',
					testHelpers.createContext('user-jwt'),
					testHelpers.createHandle(optionsWithFallback),
				);

				expect(result).toEqual({ accessToken: 'user-token' });
				expect(mockCredentialsRepository.findOneBy).not.toHaveBeenCalled();
				expect(mockEventService.emit).not.toHaveBeenCalled();
			});

			it('should throw on a per-user miss when no fallback is configured', async () => {
				mockStorage.getCredentialData.mockResolvedValue(null);

				const error: unknown = await resolver
					.getSecret(
						'cred-1',
						testHelpers.createContext('user-jwt'),
						testHelpers.createHandle(validOptions),
					)
					.catch((e: unknown) => e);

				expect(error).toBeInstanceOf(CredentialResolverDataNotFoundError);
				expect(error).not.toBeInstanceOf(CredentialResolverFallbackAvailableError);
				expect(mockCredentialsRepository.findOneBy).not.toHaveBeenCalled();
				expect(mockEventService.emit).not.toHaveBeenCalled();
			});

			it('should report a per-user miss with the fallback and load it only on request', async () => {
				mockStorage.getCredentialData.mockResolvedValue(null);
				arrangeRows();
				mockCipher.decryptV2.mockResolvedValue('{"accessToken":"shared-token"}');

				const miss = await getMiss();

				expect(mockCredentialsRepository.findOneBy).not.toHaveBeenCalled();
				expect(mockEventService.emit).not.toHaveBeenCalled();

				await expect(miss.loadFallback()).resolves.toEqual({ accessToken: 'shared-token' });
				expect(mockCredentialsRepository.findOneBy).toHaveBeenCalledWith({
					id: fallbackCredentialId,
				});
				expect(mockCipher.decryptV2).toHaveBeenCalledWith('encrypted-fallback');
				expect(mockEventService.emit).toHaveBeenCalledWith('dynamic-credential-fallback-used', {
					credentialId: 'cred-1',
					resolverId: 'test-resolver-id',
					fallbackCredentialId,
					subject: 'oauth-subject-123',
				});
			});

			it('should serve the fallback credential when the identity cannot be resolved', async () => {
				mockIdentifier.resolve.mockRejectedValue(new Error('No identity in context'));
				arrangeRows();
				mockCipher.decryptV2.mockResolvedValue('{"accessToken":"shared-token"}');

				const result = await resolver.getSecret(
					'cred-1',
					testHelpers.createContext(''),
					testHelpers.createHandle(optionsWithFallback),
				);

				expect(result).toEqual({ accessToken: 'shared-token' });
				expect(mockStorage.getCredentialData).not.toHaveBeenCalled();
				expect(mockEventService.emit).toHaveBeenCalledWith('dynamic-credential-fallback-used', {
					credentialId: 'cred-1',
					resolverId: 'test-resolver-id',
					fallbackCredentialId,
					subject: undefined,
				});
			});

			it('should rethrow the identifier error when the fallback credential is missing', async () => {
				const identifierError = new Error('No identity in context');
				mockIdentifier.resolve.mockRejectedValue(identifierError);
				arrangeRows(null);

				const error: unknown = await resolver
					.getSecret(
						'cred-1',
						testHelpers.createContext(''),
						testHelpers.createHandle(optionsWithFallback),
					)
					.catch((e: unknown) => e);

				expect(error).toBe(identifierError);
				expect(error).not.toBeInstanceOf(CredentialResolverDataNotFoundError);
				expect(mockStorage.getCredentialData).not.toHaveBeenCalled();
				expect(mockEventService.emit).not.toHaveBeenCalled();
			});

			it('should propagate the identifier error when no fallback is configured', async () => {
				mockIdentifier.resolve.mockRejectedValue(new Error('No identity in context'));

				await expect(
					resolver.getSecret(
						'cred-1',
						testHelpers.createContext(''),
						testHelpers.createHandle(validOptions),
					),
				).rejects.toThrow('No identity in context');
				expect(mockEventService.emit).not.toHaveBeenCalled();
			});

			it('should report the fallback when per-user data is unreadable', async () => {
				mockStorage.getCredentialData.mockResolvedValue('encrypted-corrupted');
				arrangeRows();
				mockCipher.decryptV2
					.mockResolvedValueOnce('not-json{{{')
					.mockResolvedValueOnce('{"accessToken":"shared-token"}');

				const miss = await getMiss();

				await expect(miss.loadFallback()).resolves.toEqual({ accessToken: 'shared-token' });
				expect(mockEventService.emit).toHaveBeenCalledWith(
					'dynamic-credential-fallback-used',
					expect.objectContaining({ fallbackCredentialId }),
				);
			});

			it.each([
				['is missing', null],
				[
					'has no data',
					{ id: fallbackCredentialId, type: 'oAuth2Api', data: '' } as CredentialsEntity,
				],
			])('should throw a miss when the fallback credential %s', async (_label, row) => {
				mockStorage.getCredentialData.mockResolvedValue(null);
				arrangeRows(row);

				const miss = await getMiss();

				await expect(miss.loadFallback()).rejects.toThrow(CredentialResolverDataNotFoundError);
				expect(mockLogger.error).toHaveBeenCalledWith(
					'OAuth resolver fallback credential not found or empty',
					expect.objectContaining({ fallbackCredentialId }),
				);
				expect(mockEventService.emit).not.toHaveBeenCalled();
			});

			it('should throw a miss when the fallback credential cannot be decrypted', async () => {
				mockStorage.getCredentialData.mockResolvedValue(null);
				arrangeRows();
				mockCipher.decryptV2.mockRejectedValue(new Error('decrypt failed'));

				const miss = await getMiss();

				await expect(miss.loadFallback()).rejects.toThrow(CredentialResolverDataNotFoundError);
				expect(mockEventService.emit).not.toHaveBeenCalled();
			});

			describe('fallback eligibility', () => {
				beforeEach(() => {
					mockStorage.getCredentialData.mockResolvedValue(null);
					mockCipher.decryptV2.mockResolvedValue('{"accessToken":"shared-token"}');
				});

				it('should serve a fallback of the same type that the owning project can access', async () => {
					arrangeRows();

					const miss = await getMiss();

					await expect(miss.loadFallback()).resolves.toEqual({ accessToken: 'shared-token' });
					expect(mockSharedCredentialsRepository.findCredentialOwningProject).toHaveBeenCalledWith(
						'cred-1',
					);
					expect(
						mockSharedCredentialsRepository.getFilteredAccessibleCredentials,
					).toHaveBeenCalledWith(['project-1'], [fallbackCredentialId]);
				});

				it('should serve a global fallback of the same type without a project check', async () => {
					arrangeRows({ ...fallbackRow, isGlobal: true } as CredentialsEntity);

					const miss = await getMiss();

					await expect(miss.loadFallback()).resolves.toEqual({ accessToken: 'shared-token' });
					expect(
						mockSharedCredentialsRepository.findCredentialOwningProject,
					).not.toHaveBeenCalled();
				});

				it('should refuse a fallback of a different credential type', async () => {
					arrangeRows({
						...fallbackRow,
						type: 'httpHeaderAuth',
						isGlobal: true,
					} as CredentialsEntity);

					const miss = await getMiss();

					await expect(miss.loadFallback()).rejects.toThrow(CredentialResolverDataNotFoundError);
					expect(mockCipher.decryptV2).not.toHaveBeenCalled();
					expect(mockLogger.error).toHaveBeenCalledWith(
						'OAuth resolver fallback credential has a different type',
						expect.objectContaining({ fallbackCredentialId }),
					);
					expect(mockEventService.emit).not.toHaveBeenCalled();
				});

				it('should refuse a fallback that the owning project cannot access', async () => {
					arrangeRows();
					mockSharedCredentialsRepository.getFilteredAccessibleCredentials.mockResolvedValue([]);

					const miss = await getMiss();

					await expect(miss.loadFallback()).rejects.toThrow(CredentialResolverDataNotFoundError);
					expect(mockCipher.decryptV2).not.toHaveBeenCalled();
					expect(mockEventService.emit).not.toHaveBeenCalled();
				});

				it('should refuse a fallback when the requested credential has no owning project', async () => {
					arrangeRows();
					mockSharedCredentialsRepository.findCredentialOwningProject.mockResolvedValue(undefined);

					const miss = await getMiss();

					await expect(miss.loadFallback()).rejects.toThrow(CredentialResolverDataNotFoundError);
					expect(
						mockSharedCredentialsRepository.getFilteredAccessibleCredentials,
					).not.toHaveBeenCalled();
				});
			});
		});

		describe('identifier routing', () => {
			it('should use introspection identifier when validation is oauth2-introspection', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const introspectionOptions = {
					metadataUri: 'https://auth.example.com/.well-known/openid-configuration',
					clientId: 'test-client',
					clientSecret: 'test-secret',
					subjectClaim: 'sub',
					validation: 'oauth2-introspection' as const,
				};
				const handle = testHelpers.createHandle(introspectionOptions);

				mockIdentifier.resolve.mockResolvedValue('introspection-subject-123');
				mockIdentifier.validateOptions.mockResolvedValue(undefined);
				mockStorage.getCredentialData.mockResolvedValue('encrypted-data');
				mockCipher.decryptV2.mockResolvedValue('{"apiKey":"test-key"}');

				await resolver.getSecret(credentialId, context, handle);

				expect(mockIdentifier.resolve).toHaveBeenCalledWith(context, introspectionOptions);
				expect(mockIdentifierUserInfo.resolve).not.toHaveBeenCalled();
			});

			it('should use userinfo identifier when validation is oauth2-userinfo', async () => {
				const credentialId = 'cred-123';
				const context = testHelpers.createContext('access-token-xyz');
				const userInfoOptions = {
					metadataUri: 'https://auth.example.com/.well-known/openid-configuration',
					subjectClaim: 'sub',
					validation: 'oauth2-userinfo' as const,
				};
				const handle = testHelpers.createHandle(userInfoOptions);

				mockIdentifierUserInfo.resolve.mockResolvedValue('userinfo-subject-456');
				mockIdentifierUserInfo.validateOptions.mockResolvedValue(undefined);
				mockStorage.getCredentialData.mockResolvedValue('encrypted-data');
				mockCipher.decryptV2.mockResolvedValue('{"apiKey":"test-key"}');

				await resolver.getSecret(credentialId, context, handle);

				expect(mockIdentifierUserInfo.resolve).toHaveBeenCalledWith(context, userInfoOptions);
				expect(mockIdentifier.resolve).not.toHaveBeenCalled();
			});

			it('should use the JWT claim identifier when validation is oauth2-jwt-claim', async () => {
				const context = testHelpers.createContext('access-token-xyz');
				const jwtClaimOptions = {
					metadataUri: 'https://auth.example.com/.well-known/openid-configuration',
					subjectClaim: 'oid',
					validation: 'oauth2-jwt-claim' as const,
					audience: 'api://n8n',
				};
				const handle = testHelpers.createHandle(jwtClaimOptions);

				mockIdentifierJwtClaim.resolve.mockResolvedValue('jwt-subject-789');
				mockStorage.getCredentialData.mockResolvedValue('encrypted-data');
				mockCipher.decryptV2.mockResolvedValue('{"apiKey":"test-key"}');

				await resolver.getSecret('cred-123', context, handle);

				expect(mockIdentifierJwtClaim.resolve).toHaveBeenCalledWith(
					context,
					expect.objectContaining(jwtClaimOptions),
				);
				expect(mockIdentifier.resolve).not.toHaveBeenCalled();
				expect(mockIdentifierUserInfo.resolve).not.toHaveBeenCalled();
			});

			it('should route validateOptions to correct identifier based on validation method', async () => {
				const introspectionOptions = {
					metadataUri: 'https://auth.example.com/.well-known/openid-configuration',
					clientId: 'test-client',
					clientSecret: 'test-secret',
					subjectClaim: 'sub',
					validation: 'oauth2-introspection' as const,
				};

				const userInfoOptions = {
					metadataUri: 'https://auth.example.com/.well-known/openid-configuration',
					subjectClaim: 'sub',
					validation: 'oauth2-userinfo' as const,
				};

				mockIdentifier.validateOptions.mockResolvedValue(undefined);
				mockIdentifierUserInfo.validateOptions.mockResolvedValue(undefined);

				await resolver.validateOptions(introspectionOptions);
				expect(mockIdentifier.validateOptions).toHaveBeenCalledWith(introspectionOptions);
				expect(mockIdentifierUserInfo.validateOptions).not.toHaveBeenCalled();

				vi.clearAllMocks();

				await resolver.validateOptions(userInfoOptions);
				expect(mockIdentifierUserInfo.validateOptions).toHaveBeenCalledWith(userInfoOptions);
				expect(mockIdentifier.validateOptions).not.toHaveBeenCalled();
			});
		});
	});
});
