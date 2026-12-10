import assert from 'node:assert';

import type { MigrationContext, ReversibleMigration } from '../migration-types';

const tableName = 'dynamic_credential_resolver';
const columnName = 'oidcSeedSource';

/**
 * Adds a nullable `oidcSeedSource` column so a resolver can opt into OIDC-driven
 * credential seeding. `NULL` keeps existing rows inert.
 *
 * Raw `ALTER TABLE` because the schema builder recreates the table on SQLite, and the
 * per-user credential tables reference it with `ON DELETE CASCADE`.
 *
 * Idempotent because earlier fork builds added the same column under other migration
 * names; on those databases `up()` records a no-op instead of failing on the DDL.
 */
export class AddOidcSeedSourceToCredentialResolver1785500832627 implements ReversibleMigration {
	async up({ escape, queryRunner, runQuery, tablePrefix }: MigrationContext) {
		const table = await queryRunner.getTable(`${tablePrefix}${tableName}`);
		assert(table, `${tableName} table not found`);

		if (table.findColumnByName(columnName)) return;

		const escapedTable = escape.tableName(tableName);
		const escapedColumn = escape.columnName(columnName);
		await runQuery(`ALTER TABLE ${escapedTable} ADD COLUMN ${escapedColumn} VARCHAR(64)`);
	}

	async down({ escape, queryRunner, runQuery, tablePrefix }: MigrationContext) {
		const table = await queryRunner.getTable(`${tablePrefix}${tableName}`);
		assert(table, `${tableName} table not found`);

		if (!table.findColumnByName(columnName)) return;

		const escapedTable = escape.tableName(tableName);
		const escapedColumn = escape.columnName(columnName);
		await runQuery(`ALTER TABLE ${escapedTable} DROP COLUMN ${escapedColumn}`);
	}
}
