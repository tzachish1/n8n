import type { Logger } from '@n8n/backend-common';

import { MigrateNodeGovernanceToTypeAvailabilityPolicies1796300000000 as Migration } from '../common/1796300000000-MigrateNodeGovernanceToTypeAvailabilityPolicies';
import type { MigrationContext } from '../migration-types';

type Row = Record<string, unknown>;
type Params = Record<string, unknown>;

type Fixture = {
	prefix?: string;
	isPostgres?: boolean;
	/** Legacy tables that exist. Defaults to all of them. */
	tables?: string[];
	hasProjectColumn?: boolean;
	settings?: Array<{ key: string; value: string }>;
	policies?: Row[];
	assignments?: Array<{ policyId: string; projectId: string }>;
	categoryMembers?: Array<{ slug: string; nodeType: string }>;
	projectDefaults?: Array<{ id: string; behavior: string }>;
	existingScopes?: Array<{
		id?: string;
		kind: string;
		projectId: string | null;
		defaultAction?: string;
		rules?: Array<{ action: string; selector: { kind: string; value: string } }>;
	}>;
};

const ALL_LEGACY_TABLES = [
	'node_governance_policy',
	'node_category',
	'node_category_assignment',
	'policy_project_assignment',
	'node_access_request',
];

type Insert = { table: string; params: Params };

function setup(fixture: Fixture = {}) {
	const prefix = fixture.prefix ?? '';
	const isPostgres = fixture.isPostgres ?? false;
	const existingTables = new Set(fixture.tables ?? ALL_LEGACY_TABLES);
	const inserts: Insert[] = [];
	const statements: string[] = [];
	const dropped: string[] = [];
	const droppedColumns: Array<{ table: string; columns: string[] }> = [];
	const hasTableCalls: string[] = [];

	const table = (name: string) => `"${prefix}${name}"`;

	const runQuery = vi.fn(async (sql: string, params: Params = {}): Promise<unknown> => {
		statements.push(sql);
		const insertTarget = /^\s*INSERT INTO "([^"]+)"/.exec(sql);

		if (insertTarget) {
			inserts.push({ table: insertTarget[1], params });
			return [];
		}
		if (sql.includes('COUNT(*)')) return [{ count: 0 }];
		if (sql.startsWith('DELETE')) return [];

		if (sql.includes(`FROM ${table('settings')}`)) return fixture.settings ?? [];
		if (sql.includes(`FROM ${table('node_governance_policy')}`)) return fixture.policies ?? [];
		if (sql.includes(`FROM ${table('policy_project_assignment')}`))
			return fixture.assignments ?? [];
		if (sql.includes(`FROM ${table('node_category_assignment')}`))
			return fixture.categoryMembers ?? [];
		if (sql.includes('governanceDefaultBehavior')) return fixture.projectDefaults ?? [];
		if (sql.includes(`FROM ${table('type_availability_policy_scope')}`)) {
			const match = (fixture.existingScopes ?? []).find(
				(scope) => scope.kind === params.kind && scope.projectId === (params.projectId ?? null),
			);
			return match
				? [{ id: match.id ?? 'existing', defaultAction: match.defaultAction ?? 'allow' }]
				: [];
		}
		if (sql.includes(`FROM ${table('type_availability_policy_attachment')}`)) {
			const match = (fixture.existingScopes ?? []).find(
				(scope) => (scope.id ?? 'existing') === params.scopeId,
			);
			if (!match?.rules?.length) return [];
			return [{ rules: JSON.stringify(match.rules), priority: 0 }];
		}

		throw new Error(`Unexpected query: ${sql}`);
	});

	const context = {
		logger: { info: vi.fn(), warn: vi.fn() } as unknown as Logger,
		migrationName: 'MigrateNodeGovernanceToTypeAvailabilityPolicies1796300000000',
		tablePrefix: prefix,
		dbType: isPostgres ? 'postgresdb' : 'sqlite',
		isPostgres,
		isSqlite: !isPostgres,
		parseJson: (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value),
		escape: {
			columnName: (name: string) => `"${name}"`,
			tableName: table,
		},
		queryRunner: {
			hasTable: async (name: string) => {
				hasTableCalls.push(name);
				return [...existingTables].some((legacy) => `${prefix}${legacy}` === name);
			},
			hasColumn: async (tableName: string, column: string) =>
				tableName === `${prefix}project` &&
				column === 'governanceDefaultBehavior' &&
				(fixture.hasProjectColumn ?? true),
		},
		runQuery,
		schemaBuilder: {
			dropTable: async (name: string) => {
				dropped.push(name);
			},
			dropColumns: async (name: string, columns: string[]) => {
				droppedColumns.push({ table: name, columns });
			},
		},
	} as unknown as MigrationContext;

	const run = async () => await new Migration().up(context);

	/** Rows written to one table, with the rules of a policy document parsed. */
	const written = (name: string) =>
		inserts.filter((insert) => insert.table === `${prefix}${name}`).map((insert) => insert.params);

	const policyDocuments = () =>
		written('type_availability_policy').map((params) => ({
			id: params.id as string,
			kind: params.kind as string,
			rules: JSON.parse(params.rules as string) as Array<{
				id: string;
				action: string;
				selector: { kind: string; value: string };
			}>,
		}));

	const scopes = () =>
		written('type_availability_policy_scope').map((params) => ({
			id: params.id as string,
			kind: params.kind as string,
			projectId: params.projectId as string | null,
			defaultAction: params.defaultAction as string,
		}));

	/** `kind@project` to the default action and rules the scope ends up with. */
	const summary = () => {
		const attachments = written('type_availability_policy_attachment');
		const documents = policyDocuments();

		return Object.fromEntries(
			scopes().map((scope) => {
				const attachment = attachments.find((candidate) => candidate.scopeId === scope.id);
				const document = documents.find((candidate) => candidate.id === attachment?.policyId);
				const rules = (document?.rules ?? []).map(
					(rule) => `${rule.action}:${rule.selector.kind}:${rule.selector.value}`,
				);
				return [`${scope.kind}@${scope.projectId ?? 'instance'}`, [scope.defaultAction, ...rules]];
			}),
		);
	};

	return {
		context,
		run,
		runQuery,
		statements,
		dropped,
		droppedColumns,
		hasTableCalls,
		written,
		policyDocuments,
		scopes,
		summary,
	};
}

const policy = (
	id: string,
	policyType: string,
	scope: string,
	targetType: string,
	targetValue: string,
): Row => ({ id, policyType, scope, targetType, targetValue });

describe('MigrateNodeGovernanceToTypeAvailabilityPolicies1796300000000', () => {
	describe('without legacy data', () => {
		it('writes nothing and drops nothing on a fresh database', async () => {
			const { run, written, dropped, droppedColumns, runQuery } = setup({
				tables: [],
				hasProjectColumn: false,
			});

			await run();

			expect(written('type_availability_policy_scope')).toEqual([]);
			expect(written('type_availability_policy')).toEqual([]);
			expect(dropped).toEqual([]);
			expect(droppedColumns).toEqual([]);
			expect(runQuery).not.toHaveBeenCalled();
		});

		it('writes no scope when the configuration is the allow-all default', async () => {
			const { run, scopes } = setup({
				settings: [{ key: 'governance.defaultBehavior', value: '"allow"' }],
			});

			await run();

			expect(scopes()).toEqual([]);
		});
	});

	describe('global default behavior', () => {
		// Credential types keep an allow default: a deny default would also refuse the credentials of
		// the nodes the admin allowed.
		it.each([
			['"block"', 'deny'],
			['"allow"', 'allow'],
			['not json', 'allow'],
			['"something-else"', 'allow'],
		])('maps the stored value %s to a "%s" instance default', async (value, expected) => {
			const { run, summary } = setup({
				settings: [{ key: 'governance.defaultBehavior', value }],
			});

			await run();

			expect(summary()).toEqual(expected === 'deny' ? { 'node-types@instance': ['deny'] } : {});
		});

		it('falls back to the namespaced key', async () => {
			const { run, summary } = setup({
				settings: [{ key: 'features.governance.defaultBehavior', value: '"block"' }],
			});

			await run();

			expect(summary()['node-types@instance']).toEqual(['deny']);
		});

		it('allows when the setting is missing', async () => {
			const { run, scopes } = setup({ settings: [] });

			await run();

			expect(scopes()).toEqual([]);
		});
	});

	describe('policy rules', () => {
		it('translates direct node and credential policies, blocks before allows', async () => {
			const { run, summary } = setup({
				policies: [
					policy('p1', 'allow', 'global', 'node', 'n8n-nodes-base.github'),
					policy('p2', 'block', 'global', 'node', 'n8n-nodes-base.slack'),
					policy('p3', 'allow', 'global', 'node', 'n8n-creds-base.sysdigApi'),
					policy('p4', 'block', 'global', 'node', 'n8n-creds-base.virusTotalApi'),
				],
			});

			await run();

			expect(summary()).toEqual({
				'node-types@instance': [
					'allow',
					'deny:name:n8n-nodes-base.slack',
					'allow:name:n8n-nodes-base.github',
				],
				'credential-types@instance': ['allow', 'deny:name:virusTotalApi', 'allow:name:sysdigApi'],
			});
		});

		it('expands a category into a rule per member and sorts credential-only nodes out', async () => {
			const { run, summary } = setup({
				policies: [
					policy('p1', 'block', 'global', 'category', 'messaging'),
					policy('p2', 'block', 'global', 'category', 'empty'),
				],
				categoryMembers: [
					{ slug: 'messaging', nodeType: 'n8n-creds-base.zabbixApi' },
					{ slug: 'messaging', nodeType: 'n8n-nodes-base.discord' },
					{ slug: 'messaging', nodeType: 'n8n-nodes-base.slack' },
				],
			});

			await run();

			expect(summary()).toEqual({
				'node-types@instance': [
					'allow',
					'deny:name:n8n-nodes-base.discord',
					'deny:name:n8n-nodes-base.slack',
				],
				'credential-types@instance': ['allow', 'deny:name:zabbixApi'],
			});
		});

		it('lists a type once when several policies name it', async () => {
			const { run, policyDocuments } = setup({
				policies: [
					policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack'),
					policy('p2', 'block', 'global', 'category', 'messaging'),
				],
				categoryMembers: [{ slug: 'messaging', nodeType: 'n8n-nodes-base.slack' }],
			});

			await run();

			expect(policyDocuments()[0].rules).toHaveLength(1);
		});

		it('skips a policy with unrecognised values', async () => {
			const { run, scopes, context } = setup({
				policies: [policy('p1', 'maybe', 'global', 'node', 'n8n-nodes-base.slack')],
			});

			await run();

			expect(scopes()).toEqual([]);
			expect(context.logger.warn).toHaveBeenCalledWith(expect.stringContaining('legacy policy p1'));
		});

		it('gives every rule a unique id and stores the document under the policy kind', async () => {
			const { run, policyDocuments, written } = setup({
				policies: [
					policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack'),
					policy('p2', 'block', 'global', 'node', 'n8n-nodes-base.discord'),
				],
			});

			await run();

			const [document] = policyDocuments();
			expect(document.kind).toBe('node-types');
			expect(new Set(document.rules.map((rule) => rule.id)).size).toBe(2);
			expect(written('type_availability_policy')[0].updatedBy).toBe('environment');
			expect(written('type_availability_policy_attachment')).toEqual([
				{ scopeId: expect.any(String), policyId: document.id },
			]);
		});
	});

	describe('team projects', () => {
		it('writes a project scope from assigned policies and its own default', async () => {
			const { run, summary } = setup({
				policies: [
					policy('p1', 'block', 'projects', 'node', 'n8n-nodes-base.slack'),
					policy('p2', 'allow', 'projects', 'node', 'n8n-nodes-base.github'),
				],
				assignments: [
					{ policyId: 'p1', projectId: 'team-1' },
					{ policyId: 'p2', projectId: 'team-1' },
					{ policyId: 'p2', projectId: 'team-2' },
				],
				projectDefaults: [{ id: 'team-2', behavior: 'block' }],
			});

			await run();

			expect(summary()).toEqual({
				'node-types@team-1': [
					'allow',
					'allow:name:n8n-nodes-base.github',
					'deny:name:n8n-nodes-base.slack',
				],
				'node-types@team-2': ['deny', 'allow:name:n8n-nodes-base.github'],
			});
		});

		it('delegates a global block that a project allows', async () => {
			const { run, summary } = setup({
				policies: [
					policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack'),
					policy('p2', 'allow', 'projects', 'node', 'n8n-nodes-base.slack'),
				],
				assignments: [{ policyId: 'p2', projectId: 'team-1' }],
			});

			await run();

			expect(summary()).toEqual({
				'node-types@instance': ['allow', 'delegate:name:n8n-nodes-base.slack'],
				'node-types@team-1': ['allow', 'allow:name:n8n-nodes-base.slack'],
			});
		});

		it('delegates the instance default when a project allows a type under a global block default', async () => {
			const { run, summary } = setup({
				settings: [{ key: 'governance.defaultBehavior', value: '"block"' }],
				policies: [policy('p1', 'allow', 'projects', 'node', 'n8n-nodes-base.github')],
				assignments: [{ policyId: 'p1', projectId: 'team-1' }],
			});

			await run();

			expect(summary()).toEqual({
				'node-types@instance': ['delegate'],
				'node-types@team-1': ['deny', 'allow:name:n8n-nodes-base.github'],
			});
		});

		it('keeps a global allow ahead of a project block and a project block default', async () => {
			const { run, summary } = setup({
				settings: [{ key: 'governance.defaultBehavior', value: '"block"' }],
				policies: [
					policy('p1', 'allow', 'global', 'node', 'n8n-nodes-base.github'),
					policy('p2', 'block', 'projects', 'node', 'n8n-nodes-base.github'),
				],
				assignments: [{ policyId: 'p2', projectId: 'team-1' }],
				projectDefaults: [{ id: 'team-2', behavior: 'block' }],
			});

			await run();

			expect(summary()).toEqual({
				'node-types@instance': ['deny', 'allow:name:n8n-nodes-base.github'],
				'node-types@team-2': ['deny', 'allow:name:n8n-nodes-base.github'],
			});
		});

		it('warns that a project "allow" default cannot widen a global "block" default', async () => {
			const { run, context } = setup({
				settings: [{ key: 'governance.defaultBehavior', value: '"block"' }],
				projectDefaults: [{ id: 'team-1', behavior: 'allow' }],
			});

			await run();

			expect(context.logger.warn).toHaveBeenCalledWith(expect.stringContaining('Project team-1'));
		});

		it('ignores assignments to personal projects, which the queries leave out', async () => {
			const { run, scopes, statements } = setup({
				policies: [policy('p1', 'block', 'projects', 'node', 'n8n-nodes-base.slack')],
				assignments: [],
			});

			await run();

			expect(scopes()).toEqual([]);
			const assignmentQuery = statements.find((sql) =>
				sql.includes('"policy_project_assignment" a'),
			);
			expect(assignmentQuery).toContain('"type" = \'team\'');
			const overridesQuery = statements.find((sql) =>
				sql.includes('governanceDefaultBehavior" AS behavior'),
			);
			expect(overridesQuery).toContain('"type" = \'team\'');
		});
	});

	describe('idempotency', () => {
		it('keeps a scope that already enforces the legacy rules without duplicating them', async () => {
			const { run, scopes, written } = setup({
				policies: [policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack')],
				existingScopes: [
					{
						kind: 'node-types',
						projectId: null,
						rules: [{ action: 'deny', selector: { kind: 'name', value: 'n8n-nodes-base.slack' } }],
					},
				],
			});

			await run();

			expect(scopes()).toEqual([]);
			expect(written('type_availability_policy')).toEqual([]);
		});

		it('attaches missing legacy deny rules to an existing scope that lacks them', async () => {
			const { run, scopes, policyDocuments, written } = setup({
				policies: [policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack')],
				existingScopes: [{ id: 'existing-scope', kind: 'node-types', projectId: null, rules: [] }],
			});

			await run();

			expect(scopes()).toEqual([]);
			expect(policyDocuments()).toEqual([
				{
					id: expect.any(String),
					kind: 'node-types',
					rules: [
						{
							id: expect.any(String),
							action: 'deny',
							selector: { kind: 'name', value: 'n8n-nodes-base.slack' },
						},
					],
				},
			]);
			expect(written('type_availability_policy_attachment')).toEqual([
				{ scopeId: 'existing-scope', policyId: expect.any(String), priority: 0 },
			]);
		});

		it('writes the missing kind next to an existing one', async () => {
			const { run, scopes } = setup({
				policies: [
					policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack'),
					policy('p2', 'block', 'global', 'node', 'n8n-creds-base.virusTotalApi'),
				],
				existingScopes: [
					{
						kind: 'node-types',
						projectId: null,
						rules: [{ action: 'deny', selector: { kind: 'name', value: 'n8n-nodes-base.slack' } }],
					},
				],
			});

			await run();

			expect(scopes().map((scope) => scope.kind)).toEqual(['credential-types']);
		});
	});

	describe('rolling-upgrade safety', () => {
		it('preserves legacy tables, project column, and settings during conversion', async () => {
			const { run, dropped, droppedColumns, statements } = setup({
				policies: [policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack')],
			});

			await run();

			expect(dropped).toEqual([]);
			expect(droppedColumns).toEqual([]);
			expect(statements.find((sql) => sql.startsWith('DELETE FROM "settings"'))).toBeUndefined();
		});
	});

	describe.each([
		['sqlite', false, ''],
		['sqlite with a prefix', false, 'pre_'],
		['postgres', true, ''],
		['postgres with a prefix', true, 'pre_'],
	])('on %s', (_label, isPostgres, prefix) => {
		const fixture: Fixture = {
			prefix,
			isPostgres,
			settings: [{ key: 'governance.defaultBehavior', value: '"block"' }],
			policies: [policy('p1', 'block', 'global', 'node', 'n8n-nodes-base.slack')],
		};

		it('writes the same rows through quoted, prefixed identifiers and named parameters', async () => {
			const { run, summary, statements, hasTableCalls, dropped } = setup(fixture);

			await run();

			expect(summary()).toEqual({
				'node-types@instance': ['deny', 'deny:name:n8n-nodes-base.slack'],
			});
			expect(hasTableCalls).toEqual(ALL_LEGACY_TABLES.map((name) => `${prefix}${name}`));
			expect(dropped).toEqual([]);

			for (const sql of statements) {
				expect(sql).not.toMatch(/\$\d/);
				for (const [, name] of sql.matchAll(/(?:FROM|INTO|JOIN) "([^"]+)"/g)) {
					expect(name.startsWith(prefix)).toBe(true);
				}
			}
		});
	});
});
