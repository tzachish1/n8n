import { WithTimestampsAndStringId } from '@n8n/db';
import type { CredentialResolverConfiguration } from '@n8n/decorators';
import { Column, Entity } from '@n8n/typeorm';

@Entity()
export class DynamicCredentialResolver extends WithTimestampsAndStringId {
	@Column({ type: 'varchar', length: 128 })
	name: string;

	@Column({ type: 'varchar', length: 128 })
	type: string;

	@Column({ type: 'text' })
	config: string;

	/**
	 * Capture source for OIDC-driven seeding (`'oidc'`), or `null` to opt out. A string
	 * rather than a boolean so other sources need no migration.
	 */
	@Column({ type: 'varchar', length: 64, nullable: true })
	oidcSeedSource?: string | null;

	/** Decrypted config, not persisted to the database */
	decryptedConfig?: CredentialResolverConfiguration;
}
