import {
	createTestMigrationContext,
	initDbUpToMigration,
	runSingleMigration,
	type TestMigrationContext,
} from '@n8n/backend-test-utils';
import { DbConnection } from '@n8n/db';
import { Container } from '@n8n/di';
import { DataSource } from '@n8n/typeorm';

const MIGRATION_NAME = 'MigrateNodeGovernanceToTypeAvailabilityPolicies1796300000000';

const POLICY_TABLE = 'type_availability_policy';
const SCOPE_TABLE = 'type_availability_policy_scope';
const ATTACHMENT_TABLE = 'type_availability_policy_attachment';

const LEGACY_TABLES = [
	'node_access_request',
	'policy_project_assignment',
	'node_category_assignment',
	'node_governance_policy',
	'node_category',
];

type Rule = { action: string; selector: { kind: string; value: string } };
type ScopeView = { defaultAction: string; rules: Rule[] };

describe('MigrateNodeGovernanceToTypeAvailabilityPolicies migration', () => {
	let dataSource: DataSource;

	beforeAll(async () => {
		await Container.get(DbConnection).init();
		dataSource = Container.get(DataSource);
	});

	beforeEach(async () => {
		await withContext(async ({ queryRunner }) => await queryRunner.clearDatabase());
		await initDbUpToMigration(MIGRATION_NAME);
		await withContext(async (context) => {
			await insert(context, 'project', { id: 'team-1', name: 'Team 1', type: 'team' });
			await insert(context, 'project', { id: 'team-2', name: 'Team 2', type: 'team' });
			await insert(context, 'project', { id: 'personal-1', name: 'Personal', type: 'personal' });
		});
	});

	afterAll(async () => {
		await Container.get(DbConnection).close();
	});

	async function withContext<T>(run: (context: TestMigrationContext) => Promise<T>): Promise<T> {
		const context = createTestMigrationContext(dataSource);

		try {
			return await run(context);
		} finally {
			await context.queryRunner.release();
		}
	}

	async function insert(
		{ escape, runQuery }: TestMigrationContext,
		table: string,
		row: Record<string, unknown>,
	) {
		const columns = Object.keys(row);
		await runQuery(
			`INSERT INTO ${escape.tableName(table)} (${columns
				.map((column) => escape.columnName(column))
				.join(', ')}) VALUES (${columns.map((column) => `:${column}`).join(', ')})`,
			row,
		);
	}

	/** The legacy tables are not part of the upstream schema, so the tests create them. */
	async function createLegacySchema() {
		await withContext(async ({ escape, runQuery }) => {
			const table = escape.tableName;
			const column = escape.columnName;
			const timestamps = `${column('createdAt')} timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP, ${column('updatedAt')} timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP`;

			await runQuery(
				`ALTER TABLE ${table('project')} ADD COLUMN ${column('governanceDefaultBehavior')} varchar(10)`,
			);
			await runQuery(
				`CREATE TABLE ${table('node_category')} (${column('id')} varchar(36) PRIMARY KEY, ${column('slug')} varchar(100) NOT NULL, ${column('displayName')} varchar(255) NOT NULL, ${timestamps})`,
			);
			await runQuery(
				`CREATE TABLE ${table('node_governance_policy')} (${column('id')} varchar(36) PRIMARY KEY, ${column('policyType')} varchar(10) NOT NULL, ${column('scope')} varchar(10) NOT NULL DEFAULT 'global', ${column('targetType')} varchar(20) NOT NULL, ${column('targetValue')} varchar(255) NOT NULL, ${timestamps})`,
			);
			await runQuery(
				`CREATE TABLE ${table('policy_project_assignment')} (${column('id')} varchar(36) PRIMARY KEY, ${column('policyId')} varchar(36) NOT NULL REFERENCES ${table('node_governance_policy')}(${column('id')}) ON DELETE CASCADE, ${column('projectId')} varchar(36) NOT NULL REFERENCES ${table('project')}(${column('id')}) ON DELETE CASCADE, ${timestamps})`,
			);
			await runQuery(
				`CREATE TABLE ${table('node_category_assignment')} (${column('id')} varchar(36) PRIMARY KEY, ${column('categoryId')} varchar(36) NOT NULL REFERENCES ${table('node_category')}(${column('id')}) ON DELETE CASCADE, ${column('nodeType')} varchar(255) NOT NULL, ${timestamps})`,
			);
			await runQuery(
				`CREATE TABLE ${table('node_access_request')} (${column('id')} varchar(36) PRIMARY KEY, ${column('projectId')} varchar(36) NOT NULL REFERENCES ${table('project')}(${column('id')}) ON DELETE CASCADE, ${column('nodeType')} varchar(255) NOT NULL, ${column('status')} varchar(10) NOT NULL DEFAULT 'pending', ${timestamps})`,
			);
		});
	}

	async function setGlobalDefault(value: 'allow' | 'block', key = 'governance.defaultBehavior') {
		await withContext(async ({ escape, runQuery }) => {
			await runQuery(
				`INSERT INTO ${escape.tableName('settings')} (${escape.columnName('key')}, ${escape.columnName('value')}, ${escape.columnName('loadOnStartup')}) VALUES (:key, :value, true)`,
				{ key, value: JSON.stringify(value) },
			);
		});
	}

	async function setProjectDefault(projectId: string, value: 'allow' | 'block') {
		await withContext(async ({ escape, runQuery }) => {
			await runQuery(
				`UPDATE ${escape.tableName('project')} SET ${escape.columnName('governanceDefaultBehavior')} = :value WHERE ${escape.columnName('id')} = :projectId`,
				{ value, projectId },
			);
		});
	}

	let policyCount = 0;

	async function addPolicy(
		policyType: 'allow' | 'block',
		targetType: 'node' | 'category',
		targetValue: string,
		projectIds?: string[],
	) {
		const id = `policy-${++policyCount}`;
		await withContext(async (context) => {
			await insert(context, 'node_governance_policy', {
				id,
				policyType,
				scope: projectIds ? 'projects' : 'global',
				targetType,
				targetValue,
			});
			for (const projectId of projectIds ?? []) {
				await insert(context, 'policy_project_assignment', {
					id: `${id}-${projectId}`,
					policyId: id,
					projectId,
				});
			}
		});
	}

	async function addCategory(slug: string, nodeTypes: string[]) {
		await withContext(async (context) => {
			await insert(context, 'node_category', { id: `category-${slug}`, slug, displayName: slug });
			for (const nodeType of nodeTypes) {
				await insert(context, 'node_category_assignment', {
					id: `${slug}-${nodeType}`,
					categoryId: `category-${slug}`,
					nodeType,
				});
			}
		});
	}

	async function migrate() {
		await runSingleMigration(MIGRATION_NAME);
	}

	/** One scope's default action and rules, or `null` when the scope has no row. */
	async function readScope(kind: string, projectId: string | null): Promise<ScopeView | null> {
		return await withContext(async ({ escape, runQuery }) => {
			const column = escape.columnName;
			const scopes = await runQuery<Array<{ id: string; defaultAction: string }>>(
				`SELECT ${column('id')}, ${column('defaultAction')} FROM ${escape.tableName(SCOPE_TABLE)}
				WHERE ${column('kind')} = :kind AND ${projectId === null ? `${column('projectId')} IS NULL` : `${column('projectId')} = :projectId`}`,
				{ kind, projectId },
			);
			if (scopes.length === 0) return null;

			const documents = await runQuery<Array<{ rules: string | Rule[] }>>(
				`SELECT p.${column('rules')} AS ${column('rules')} FROM ${escape.tableName(ATTACHMENT_TABLE)} a
				JOIN ${escape.tableName(POLICY_TABLE)} p ON p.${column('id')} = a.${column('policyId')}
				WHERE a.${column('scopeId')} = :scopeId ORDER BY a.${column('priority')}`,
				{ scopeId: scopes[0].id },
			);
			const rules = documents.flatMap(({ rules: stored }) =>
				typeof stored === 'string' ? (JSON.parse(stored) as Rule[]) : stored,
			);

			return { defaultAction: scopes[0].defaultAction, rules };
		});
	}

	function summarize(rules: Rule[]) {
		return rules.map((rule) => `${rule.action}:${rule.selector.kind}:${rule.selector.value}`);
	}

	async function count(table: string) {
		return await withContext(async ({ escape, runQuery }) => {
			const [{ total }] = await runQuery<Array<{ total: number | string }>>(
				`SELECT COUNT(*) AS ${escape.columnName('total')} FROM ${escape.tableName(table)}`,
			);
			return Number(total);
		});
	}

	async function tableExists(name: string) {
		return await withContext(
			async ({ queryRunner, tablePrefix }) => await queryRunner.hasTable(`${tablePrefix}${name}`),
		);
	}

	it('does nothing on a database without the legacy tables and column', async () => {
		await withContext(async ({ escape, runQuery }) => {
			await runQuery(
				`INSERT INTO ${escape.tableName('settings')} (${escape.columnName('key')}, ${escape.columnName('value')}, ${escape.columnName('loadOnStartup')}) VALUES ('unrelated.setting', '"kept"', true)`,
			);
		});

		const settingsBefore = await count('settings');
		const projectsBefore = await count('project');

		await migrate();

		expect(await count(SCOPE_TABLE)).toBe(0);
		expect(await count(POLICY_TABLE)).toBe(0);
		expect(await count(ATTACHMENT_TABLE)).toBe(0);
		expect(await count('settings')).toBe(settingsBefore);
		expect(await count('project')).toBe(projectsBefore);
	});

	it('writes no scopes when nothing deviates from allow-all', async () => {
		await createLegacySchema();
		await setGlobalDefault('allow');
		await setProjectDefault('team-1', 'allow');

		await migrate();

		expect(await count(SCOPE_TABLE)).toBe(0);
		expect(await count(POLICY_TABLE)).toBe(0);
	});

	it('maps a global "block" default to a "deny" node type default only', async () => {
		await createLegacySchema();
		await setGlobalDefault('block');

		await migrate();

		expect(await readScope('node-types', null)).toEqual({ defaultAction: 'deny', rules: [] });
		// A deny default for credential types would also refuse the credentials of allowed nodes.
		expect(await readScope('credential-types', null)).toBeNull();
		expect(await count(POLICY_TABLE)).toBe(0);
	});

	it('reads the namespaced default behavior key as well', async () => {
		await createLegacySchema();
		await setGlobalDefault('block', 'features.governance.defaultBehavior');

		await migrate();

		expect((await readScope('node-types', null))?.defaultAction).toBe('deny');
	});

	it('translates global node and credential policies into name rules', async () => {
		await createLegacySchema();
		await addPolicy('block', 'node', 'n8n-nodes-base.slack');
		await addPolicy('allow', 'node', 'n8n-nodes-base.github');
		await addPolicy('block', 'node', 'n8n-creds-base.virusTotalApi');
		await addPolicy('allow', 'node', 'n8n-creds-base.sysdigApi');

		await migrate();

		const nodes = await readScope('node-types', null);
		expect(nodes?.defaultAction).toBe('allow');
		// Blocks first, as a legacy global block beat a global allow.
		expect(summarize(nodes?.rules ?? [])).toEqual([
			'deny:name:n8n-nodes-base.slack',
			'allow:name:n8n-nodes-base.github',
		]);

		const credentials = await readScope('credential-types', null);
		expect(summarize(credentials?.rules ?? [])).toEqual([
			'deny:name:virusTotalApi',
			'allow:name:sysdigApi',
		]);
	});

	it('expands category policies into one rule per member', async () => {
		await createLegacySchema();
		await addCategory('messaging', [
			'n8n-nodes-base.slack',
			'n8n-nodes-base.discord',
			'n8n-creds-base.zabbixApi',
		]);
		await addCategory('empty', []);
		await addPolicy('block', 'category', 'messaging');
		await addPolicy('block', 'category', 'empty');
		await addPolicy('block', 'category', 'unknown-slug');

		await migrate();

		expect(summarize((await readScope('node-types', null))?.rules ?? [])).toEqual([
			'deny:name:n8n-nodes-base.discord',
			'deny:name:n8n-nodes-base.slack',
		]);
		expect(summarize((await readScope('credential-types', null))?.rules ?? [])).toEqual([
			'deny:name:zabbixApi',
		]);
	});

	it('writes team project scopes from project policies and defaults', async () => {
		await createLegacySchema();
		await addPolicy('block', 'node', 'n8n-nodes-base.slack', ['team-1']);
		await addPolicy('allow', 'node', 'n8n-nodes-base.github', ['team-1', 'team-2']);
		await setProjectDefault('team-2', 'block');

		await migrate();

		expect(await readScope('node-types', null)).toBeNull();

		const team1 = await readScope('node-types', 'team-1');
		expect(team1?.defaultAction).toBe('allow');
		expect(summarize(team1?.rules ?? [])).toEqual([
			'allow:name:n8n-nodes-base.github',
			'deny:name:n8n-nodes-base.slack',
		]);

		const team2 = await readScope('node-types', 'team-2');
		expect(team2?.defaultAction).toBe('deny');
		expect(summarize(team2?.rules ?? [])).toEqual(['allow:name:n8n-nodes-base.github']);
	});

	it('delegates a globally blocked type that a project allows', async () => {
		await createLegacySchema();
		await addPolicy('block', 'node', 'n8n-nodes-base.slack');
		await addPolicy('block', 'node', 'n8n-nodes-base.discord');
		await addPolicy('allow', 'node', 'n8n-nodes-base.slack', ['team-1']);

		await migrate();

		expect(summarize((await readScope('node-types', null))?.rules ?? [])).toEqual([
			'delegate:name:n8n-nodes-base.slack',
			'deny:name:n8n-nodes-base.discord',
		]);
		expect(summarize((await readScope('node-types', 'team-1'))?.rules ?? [])).toEqual([
			'allow:name:n8n-nodes-base.slack',
		]);
	});

	it('delegates the default when a project allows a type under a global "block" default', async () => {
		await createLegacySchema();
		await setGlobalDefault('block');
		await addPolicy('allow', 'node', 'n8n-nodes-base.github', ['team-1']);

		await migrate();

		expect((await readScope('node-types', null))?.defaultAction).toBe('delegate');
		const team1 = await readScope('node-types', 'team-1');
		expect(team1?.defaultAction).toBe('deny');
		expect(summarize(team1?.rules ?? [])).toEqual(['allow:name:n8n-nodes-base.github']);
	});

	it('lets a global allow beat a project block and a project "block" default', async () => {
		await createLegacySchema();
		await setGlobalDefault('block');
		await addPolicy('allow', 'node', 'n8n-nodes-base.github');
		await addPolicy('block', 'node', 'n8n-nodes-base.github', ['team-1']);
		await setProjectDefault('team-2', 'block');

		await migrate();

		// Team 1's block is moot, so it needs no scope. Team 2 re-lists the allow its default would deny.
		expect(await readScope('node-types', 'team-1')).toBeNull();
		expect(summarize((await readScope('node-types', 'team-2'))?.rules ?? [])).toEqual([
			'allow:name:n8n-nodes-base.github',
		]);
	});

	it('skips personal projects', async () => {
		await createLegacySchema();
		await addPolicy('block', 'node', 'n8n-nodes-base.slack', ['personal-1']);
		await setProjectDefault('personal-1', 'block');

		await migrate();

		expect(await count(SCOPE_TABLE)).toBe(0);
		expect(await count(POLICY_TABLE)).toBe(0);
	});

	it('keeps a scope that already exists, backfills missing legacy rules, and does not duplicate existing ones', async () => {
		await createLegacySchema();
		await addPolicy('block', 'node', 'n8n-nodes-base.slack');
		await addPolicy('block', 'node', 'n8n-nodes-base.discord');
		await withContext(async (context) => {
			await insert(context, SCOPE_TABLE, {
				id: 'existing-scope',
				kind: 'node-types',
				projectId: null,
				defaultAction: 'allow',
				updatedBy: 'user-1',
			});
			await insert(context, POLICY_TABLE, {
				id: 'existing-policy',
				kind: 'node-types',
				rules: JSON.stringify([
					{
						id: 'r1',
						action: 'deny',
						selector: { kind: 'name', value: 'n8n-nodes-base.slack' },
					},
				]),
				updatedBy: 'user-1',
			});
			await insert(context, ATTACHMENT_TABLE, {
				scopeId: 'existing-scope',
				policyId: 'existing-policy',
				priority: 0,
				isFloor: false,
			});
		});

		await migrate();

		const scope = await readScope('node-types', null);
		expect(scope?.defaultAction).toBe('allow');
		expect(summarize(scope?.rules ?? [])).toEqual([
			'deny:name:n8n-nodes-base.discord',
			'deny:name:n8n-nodes-base.slack',
		]);
		expect(await count(SCOPE_TABLE)).toBe(1);
		expect(await count(POLICY_TABLE)).toBe(2);
	});

	it('preserves the legacy tables, column and settings for rolling-upgrade safety', async () => {
		await createLegacySchema();
		await setGlobalDefault('block');
		await setGlobalDefault('block', 'features.governance.defaultBehavior');
		await addPolicy('block', 'node', 'n8n-nodes-base.slack', ['team-1']);
		await withContext(async (context) => {
			await insert(context, 'node_access_request', {
				id: 'request-1',
				projectId: 'team-1',
				nodeType: 'n8n-nodes-base.slack',
			});
			await context.runQuery(
				`INSERT INTO ${context.escape.tableName('settings')} (${context.escape.columnName('key')}, ${context.escape.columnName('value')}, ${context.escape.columnName('loadOnStartup')}) VALUES ('unrelated.setting', '"kept"', true)`,
			);
		});

		const projectsBefore = await count('project');

		await migrate();

		for (const table of LEGACY_TABLES) {
			expect(await tableExists(table)).toBe(true);
		}
		expect(
			await withContext(
				async ({ queryRunner, tablePrefix }) =>
					await queryRunner.hasColumn(`${tablePrefix}project`, 'governanceDefaultBehavior'),
			),
		).toBe(true);

		const settings = await withContext(
			async ({ escape, runQuery }) =>
				await runQuery<Array<{ key: string }>>(
					`SELECT ${escape.columnName('key')} AS ${escape.columnName('key')} FROM ${escape.tableName('settings')} WHERE ${escape.columnName('key')} IN ('governance.defaultBehavior', 'features.governance.defaultBehavior', 'unrelated.setting')`,
				),
		);
		expect(settings.map(({ key }) => key).sort()).toEqual([
			'features.governance.defaultBehavior',
			'governance.defaultBehavior',
			'unrelated.setting',
		]);

		expect(await count('project')).toBe(projectsBefore);
		expect(await count(SCOPE_TABLE)).toBe(2);
	});

	describe('renumbering extreme attachment priorities', () => {
		const INT32_MIN = -2147483648;
		const INT32_MAX = 2147483647;

		async function readAttachments(scopeId: string) {
			return await withContext(async ({ escape, runQuery }) => {
				const column = escape.columnName;
				const rows = await runQuery<
					Array<{
						policyId: string;
						priority: number | string;
						isFloor: boolean | number;
						rules: string | Rule[];
					}>
				>(
					`SELECT a.${column('policyId')} AS ${column('policyId')},
						a.${column('priority')} AS ${column('priority')},
						a.${column('isFloor')} AS ${column('isFloor')},
						p.${column('rules')} AS ${column('rules')}
					FROM ${escape.tableName(ATTACHMENT_TABLE)} a
					JOIN ${escape.tableName(POLICY_TABLE)} p ON p.${column('id')} = a.${column('policyId')}
					WHERE a.${column('scopeId')} = :scopeId
					ORDER BY a.${column('isFloor')} DESC, a.${column('priority')} ASC`,
					{ scopeId },
				);

				return rows.map((row) => ({
					policyId: row.policyId,
					priority: Number(row.priority),
					isFloor: Boolean(row.isFloor),
					rules: typeof row.rules === 'string' ? (JSON.parse(row.rules) as Rule[]) : row.rules,
				}));
			});
		}

		async function seedAttachment(
			scopeId: string,
			policyId: string,
			priority: number,
			rule: Rule,
			isFloor = false,
		) {
			await withContext(async (context) => {
				await insert(context, POLICY_TABLE, {
					id: policyId,
					kind: 'node-types',
					rules: JSON.stringify([{ id: `${policyId}-r1`, ...rule }]),
					updatedBy: 'user-1',
				});
				await insert(context, ATTACHMENT_TABLE, {
					scopeId,
					policyId,
					priority,
					isFloor,
				});
			});
		}

		it('prepends a legacy deny to [INT32_MIN, 1] without violating unique attachment slots', async () => {
			await createLegacySchema();
			await addPolicy('block', 'node', 'n8n-nodes-base.slack');
			await withContext(async (context) => {
				await insert(context, SCOPE_TABLE, {
					id: 'existing-scope',
					kind: 'node-types',
					projectId: null,
					defaultAction: 'allow',
					updatedBy: 'user-1',
				});
			});
			await seedAttachment('existing-scope', 'existing-first', INT32_MIN, {
				action: 'allow',
				selector: { kind: 'name', value: 'n8n-nodes-base.httpRequest' },
			});
			await seedAttachment('existing-scope', 'existing-second', 1, {
				action: 'allow',
				selector: { kind: 'name', value: 'n8n-nodes-base.github' },
			});

			await migrate();

			const attachments = await readAttachments('existing-scope');
			expect(attachments).toHaveLength(3);
			expect(attachments[0]).toMatchObject({
				priority: 0,
				isFloor: false,
			});
			expect(summarize(attachments[0].rules)).toEqual(['deny:name:n8n-nodes-base.slack']);
			expect(attachments[1]).toMatchObject({
				policyId: 'existing-first',
				priority: 1,
				isFloor: false,
			});
			expect(attachments[2]).toMatchObject({
				policyId: 'existing-second',
				priority: 2,
				isFloor: false,
			});

			// Scope version must be incremented so stale editors holding version 1 are rejected.
			const [{ version }] = await withContext(
				async ({ escape, runQuery }) =>
					await runQuery<Array<{ version: number | string }>>(
						`SELECT ${escape.columnName('version')} AS ${escape.columnName('version')} FROM ${escape.tableName(SCOPE_TABLE)} WHERE ${escape.columnName('id')} = :id`,
						{ id: 'existing-scope' },
					),
			);
			expect(Number(version)).toBe(2);
		});

		it('keeps floor and normal tiers separate when prepending a legacy deny to floor [INT32_MIN, 1]', async () => {
			await createLegacySchema();
			await addPolicy('block', 'node', 'n8n-nodes-base.slack');
			await withContext(async (context) => {
				await insert(context, SCOPE_TABLE, {
					id: 'existing-scope',
					kind: 'node-types',
					projectId: null,
					defaultAction: 'allow',
					updatedBy: 'user-1',
				});
			});
			await seedAttachment(
				'existing-scope',
				'floor-first',
				INT32_MIN,
				{
					action: 'allow',
					selector: { kind: 'name', value: 'n8n-nodes-base.httpRequest' },
				},
				true,
			);
			await seedAttachment(
				'existing-scope',
				'floor-second',
				1,
				{
					action: 'allow',
					selector: { kind: 'name', value: 'n8n-nodes-base.github' },
				},
				true,
			);
			await seedAttachment(
				'existing-scope',
				'normal-untouched',
				0,
				{
					action: 'allow',
					selector: { kind: 'name', value: 'n8n-nodes-base.discord' },
				},
				false,
			);

			await migrate();

			const attachments = await readAttachments('existing-scope');
			const floorAttachments = attachments.filter((a) => a.isFloor);
			const normalAttachments = attachments.filter((a) => !a.isFloor);

			expect(floorAttachments).toHaveLength(3);
			expect(floorAttachments[0].priority).toBe(0);
			expect(summarize(floorAttachments[0].rules)).toEqual(['deny:name:n8n-nodes-base.slack']);
			expect(floorAttachments[1]).toMatchObject({ policyId: 'floor-first', priority: 1 });
			expect(floorAttachments[2]).toMatchObject({ policyId: 'floor-second', priority: 2 });

			expect(normalAttachments).toHaveLength(1);
			expect(normalAttachments[0]).toMatchObject({ policyId: 'normal-untouched', priority: 0 });
		});

		it('appends a legacy rule to [-1, 0, INT32_MAX] without violating unique attachment slots', async () => {
			await createLegacySchema();
			await addPolicy('allow', 'node', 'n8n-nodes-base.slack');
			await withContext(async (context) => {
				await insert(context, SCOPE_TABLE, {
					id: 'existing-scope',
					kind: 'node-types',
					projectId: null,
					defaultAction: 'allow',
					updatedBy: 'user-1',
				});
			});
			await seedAttachment('existing-scope', 'existing-neg', -1, {
				action: 'allow',
				selector: { kind: 'name', value: 'n8n-nodes-base.httpRequest' },
			});
			await seedAttachment('existing-scope', 'existing-zero', 0, {
				action: 'allow',
				selector: { kind: 'name', value: 'n8n-nodes-base.github' },
			});
			await seedAttachment('existing-scope', 'existing-max', INT32_MAX, {
				action: 'allow',
				selector: { kind: 'name', value: 'n8n-nodes-base.discord' },
			});

			await migrate();

			const attachments = await readAttachments('existing-scope');
			expect(attachments).toHaveLength(4);
			expect(attachments[0]).toMatchObject({
				policyId: 'existing-neg',
				priority: 0,
				isFloor: false,
			});
			expect(attachments[1]).toMatchObject({
				policyId: 'existing-zero',
				priority: 1,
				isFloor: false,
			});
			expect(attachments[2]).toMatchObject({
				policyId: 'existing-max',
				priority: 2,
				isFloor: false,
			});
			expect(attachments[3]).toMatchObject({
				priority: 3,
				isFloor: false,
			});
			expect(summarize(attachments[3].rules)).toEqual(['allow:name:n8n-nodes-base.slack']);
		});
	});
});
