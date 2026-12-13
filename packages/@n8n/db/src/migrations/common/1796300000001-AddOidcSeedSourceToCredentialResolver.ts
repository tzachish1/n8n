import assert from 'node:assert';

import type { MigrationContext, ReversibleMigration } from '../migration-types';

const tableName = 'dynamic_credential_resolver';
const columnName = 'oidcSeedSource';
const settingsTableName = 'settings';
const createdMarkerKey = 'migration.AddOidcSeedSourceToCredentialResolver1796300000001.createdColumn';

/**
 * Adds a nullable `oidcSeedSource` column so a resolver can opt into OIDC-driven
 * credential seeding. `NULL` keeps existing rows inert.
 *
 * Raw `ALTER TABLE` because the schema builder recreates the table on SQLite, and the
 * per-user credential tables reference it with `ON DELETE CASCADE`.
 *
 * Idempotent because earlier fork builds added the same column under other migration
 * names; on those databases `up()` records a no-op instead of failing on the DDL.
 * A marker row in `settings` records whether this migration created the column so
 * `down()` only drops it when this migration added it.
 */
export class AddOidcSeedSourceToCredentialResolver1796300000001 implements ReversibleMigration {
	async up({ escape, queryRunner, runQuery, tablePrefix }: MigrationContext) {
		const table = await queryRunner.getTable(`${tablePrefix}${tableName}`);
		assert(table, `${tableName} table not found`);

		if (table.findColumnByName(columnName)) return;

		const escapedTable = escape.tableName(tableName);
		const escapedColumn = escape.columnName(columnName);
		await runQuery(`ALTER TABLE ${escapedTable} ADD COLUMN ${escapedColumn} VARCHAR(64)`);

		const escapedSettings = escape.tableName(settingsTableName);
		const col = escape.columnName;
		await runQuery(`DELETE FROM ${escapedSettings} WHERE ${col('key')} = :key`, {
			key: createdMarkerKey,
		});
		await runQuery(
			`INSERT INTO ${escapedSettings} (${col('key')}, ${col('value')}, ${col('loadOnStartup')}) VALUES (:key, :value, :loadOnStartup)`,
			{ key: createdMarkerKey, value: 'true', loadOnStartup: false },
		);
	}

	async down({ escape, queryRunner, runQuery, tablePrefix }: MigrationContext) {
		const table = await queryRunner.getTable(`${tablePrefix}${tableName}`);
		assert(table, `${tableName} table not found`);

		const escapedSettings = escape.tableName(settingsTableName);
		const col = escape.columnName;
		const markers = await runQuery<Array<{ key: string }>>(
			`SELECT ${col('key')} FROM ${escapedSettings} WHERE ${col('key')} = :key`,
			{ key: createdMarkerKey },
		);
		if (markers.length === 0) return;

		if (table.findColumnByName(columnName)) {
			const escapedTable = escape.tableName(tableName);
			const escapedColumn = escape.columnName(columnName);
			await runQuery(`ALTER TABLE ${escapedTable} DROP COLUMN ${escapedColumn}`);
		}

		await runQuery(`DELETE FROM ${escapedSettings} WHERE ${col('key')} = :key`, {
			key: createdMarkerKey,
		});
	}
}
