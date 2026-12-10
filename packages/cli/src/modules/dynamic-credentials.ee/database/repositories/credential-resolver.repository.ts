import { Service } from '@n8n/di';
import { DataSource, Repository } from '@n8n/typeorm';

import { DynamicCredentialResolver } from '../entities/credential-resolver';

@Service()
export class DynamicCredentialResolverRepository extends Repository<DynamicCredentialResolver> {
	constructor(dataSource: DataSource) {
		super(DynamicCredentialResolver, dataSource.manager);
	}

	/** Ids of the resolvers an admin opted in to seeding from the given source. */
	async findIdsByOidcSeedSource(oidcSeedSource: string): Promise<string[]> {
		const resolvers = await this.find({ where: { oidcSeedSource }, select: ['id'] });
		return resolvers.map((resolver) => resolver.id);
	}
}
