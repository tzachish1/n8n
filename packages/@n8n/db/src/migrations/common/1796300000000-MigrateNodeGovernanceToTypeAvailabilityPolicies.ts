import { generateNanoId } from '@n8n/utils/generate-nano-id';

import type { IrreversibleMigration, MigrationContext } from '../migration-types';

const POLICY_TABLE = 'type_availability_policy';
const SCOPE_TABLE = 'type_availability_policy_scope';
const ATTACHMENT_TABLE = 'type_availability_policy_attachment';

const LEGACY_POLICY_TABLE = 'node_governance_policy';
const LEGACY_CATEGORY_TABLE = 'node_category';
const LEGACY_CATEGORY_ASSIGNMENT_TABLE = 'node_category_assignment';
const LEGACY_PROJECT_ASSIGNMENT_TABLE = 'policy_project_assignment';
const LEGACY_ACCESS_REQUEST_TABLE = 'node_access_request';
const LEGACY_PROJECT_COLUMN = 'governanceDefaultBehavior';

/** The first key is what the legacy service wrote; the second is the namespaced spelling. */
const LEGACY_SETTING_KEYS = ['governance.defaultBehavior', 'features.governance.defaultBehavior'];

/** Policy kinds of the upstream module (`constants.ts` in `type-availability-policies`). */
const NODE_TYPES_KIND = 'node-types';
const CREDENTIAL_TYPES_KIND = 'credential-types';
type Kind = typeof NODE_TYPES_KIND | typeof CREDENTIAL_TYPES_KIND;
const KINDS: Kind[] = [NODE_TYPES_KIND, CREDENTIAL_TYPES_KIND];

/** The editor names a credential-only node `n8n-creds-base.<credentialType>`. */
const CREDENTIAL_ONLY_NODE_PREFIX = 'n8n-creds-base.';

/** Stands in for a user id: the policies are written by the migration, not by a person. */
const UPDATED_BY = 'environment';

type Behavior = 'allow' | 'block';
type Action = 'allow' | 'deny' | 'delegate';

type PolicyRule = {
	id: string;
	action: Action;
	selector: { kind: 'name'; value: string };
};

type ScopePlan = {
	kind: Kind;
	/** `null` is the instance scope. */
	projectId: string | null;
	defaultAction: Action;
	rules: PolicyRule[];
};

type LegacyPolicy = {
	policyType: Behavior;
	scope: 'global' | 'projects';
	targetType: 'node' | 'category';
	targetValue: string;
	/** Team projects the policy is assigned to. Always empty for a global policy. */
	projectIds: string[];
};

type LegacyData = {
	globalDefault: Behavior;
	/** In creation order, which is also the order they were authored in. */
	policies: LegacyPolicy[];
	/** Category slug to the node or credential-only node types assigned to it. */
	categoryMembers: Map<string, string[]>;
	/** Team projects that override the global default. */
	projectDefaults: Map<string, Behavior>;
};

type LegacySchema = {
	policies: boolean;
	categories: boolean;
	categoryAssignments: boolean;
	projectAssignments: boolean;
	accessRequests: boolean;
	projectColumn: boolean;
};

type Targets = Record<Kind, string[]>;

type KindBuckets = {
	globalBlock: Set<string>;
	globalAllow: Set<string>;
	projects: Map<string, { allow: Set<string>; block: Set<string> }>;
};

function isBehavior(value: unknown): value is Behavior {
	return value === 'allow' || value === 'block';
}

function isString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

/** A credential-only node is policed through its credential type, as upstream does. */
function classifyTarget(value: string): { kind: Kind; name: string } | null {
	if (!value.startsWith(CREDENTIAL_ONLY_NODE_PREFIX)) {
		return { kind: NODE_TYPES_KIND, name: value };
	}

	const name = value.slice(CREDENTIAL_ONLY_NODE_PREFIX.length);
	return name ? { kind: CREDENTIAL_TYPES_KIND, name } : null;
}

function resolveTargets(policy: LegacyPolicy, categoryMembers: Map<string, string[]>): Targets {
	const values =
		policy.targetType === 'category'
			? (categoryMembers.get(policy.targetValue) ?? [])
			: [policy.targetValue];

	const targets: Targets = { [NODE_TYPES_KIND]: [], [CREDENTIAL_TYPES_KIND]: [] };
	for (const value of values) {
		const target = classifyTarget(value);
		if (target) targets[target.kind].push(target.name);
	}
	return targets;
}

function bucketPolicies(data: LegacyData): Record<Kind, KindBuckets> {
	const buckets: Record<Kind, KindBuckets> = {
		[NODE_TYPES_KIND]: { globalBlock: new Set(), globalAllow: new Set(), projects: new Map() },
		[CREDENTIAL_TYPES_KIND]: {
			globalBlock: new Set(),
			globalAllow: new Set(),
			projects: new Map(),
		},
	};

	for (const policy of data.policies) {
		const targets = resolveTargets(policy, data.categoryMembers);

		for (const kind of KINDS) {
			const kindBuckets = buckets[kind];

			if (policy.scope === 'global') {
				const names =
					policy.policyType === 'block' ? kindBuckets.globalBlock : kindBuckets.globalAllow;
				targets[kind].forEach((name) => names.add(name));
				continue;
			}

			for (const projectId of policy.projectIds) {
				const project = kindBuckets.projects.get(projectId) ?? {
					allow: new Set<string>(),
					block: new Set<string>(),
				};
				const names = policy.policyType === 'block' ? project.block : project.allow;
				targets[kind].forEach((name) => names.add(name));
				kindBuckets.projects.set(projectId, project);
			}
		}
	}

	return buckets;
}

function nameRules(action: Action, names: Iterable<string>): PolicyRule[] {
	return [...names].map((value) => ({
		id: generateNanoId(),
		action,
		selector: { kind: 'name', value },
	}));
}

/**
 * Reproduces the legacy precedence (project allow, global block, global allow, project block,
 * then the default) on top of upstream's model, where a project can only narrow the instance.
 *
 * - A global block that some project allows becomes `delegate`, so only the projects that allow
 *   the type explicitly keep it. Every other project is denied, as before.
 * - Under a global `block` default, an instance `delegate` default does the same for types that
 *   no global rule names.
 * - A global allow wins over a project block and over a project default, so a project scope
 *   with a `deny` default lists those types as explicit allows, and drops its own blocks on them.
 *
 * The default behavior only moves to `node-types`. A credential type `deny` default would also
 * refuse the credentials of the nodes the admin allowed, which the legacy default never did, so
 * `credential-types` keeps an `allow` default and only carries the explicit `n8n-creds-base.*`
 * rules.
 */
function planKind(kind: Kind, buckets: KindBuckets, data: LegacyData): ScopePlan[] {
	const { globalBlock, globalAllow, projects } = buckets;
	const plans: ScopePlan[] = [];
	const usesDefaults = kind === NODE_TYPES_KIND;
	const globalDefault: Behavior = usesDefaults ? data.globalDefault : 'allow';
	const projectDefaults = usesDefaults ? data.projectDefaults : new Map<string, Behavior>();

	const projectAllowed = new Set([...projects.values()].flatMap(({ allow }) => [...allow]));
	// Allowed by a project only, so the instance has to delegate them instead of denying.
	const delegatable = [...projectAllowed].filter((name) => !globalBlock.has(name));
	const instanceOnlyAllow = [...globalAllow].filter((name) => !globalBlock.has(name));

	const instanceRules = [
		...[...globalBlock].map(
			(value): PolicyRule => ({
				id: generateNanoId(),
				action: projectAllowed.has(value) ? 'delegate' : 'deny',
				selector: { kind: 'name', value },
			}),
		),
		...nameRules('allow', instanceOnlyAllow),
	];

	let instanceDefault: Action = 'allow';
	if (globalDefault === 'block') {
		const needsDelegation = delegatable.some((name) => !globalAllow.has(name));
		instanceDefault = needsDelegation ? 'delegate' : 'deny';
	}

	if (instanceRules.length > 0 || instanceDefault !== 'allow') {
		plans.push({ kind, projectId: null, defaultAction: instanceDefault, rules: instanceRules });
	}

	const projectIds = new Set([
		...projects.keys(),
		...[...projectDefaults].filter(([, value]) => value === 'block').map(([id]) => id),
	]);

	for (const projectId of [...projectIds].sort()) {
		const project = projects.get(projectId);
		const projectDefault = projectDefaults.get(projectId) ?? globalDefault;
		const defaultAction: Action = projectDefault === 'block' ? 'deny' : 'allow';

		const block = [...(project?.block ?? [])].filter(
			(name) => !project?.allow.has(name) && !globalAllow.has(name),
		);
		const ownRuleCount = (project?.allow.size ?? 0) + block.length;
		const explicitlyBlocked = projectDefaults.get(projectId) === 'block';
		// Re-listing the instance allows is only needed when the project writes a scope anyway.
		if (ownRuleCount === 0 && !explicitlyBlocked) continue;

		const allow = new Set([
			...(project?.allow ?? []),
			...(defaultAction === 'deny' ? instanceOnlyAllow : []),
		]);
		const rules = [...nameRules('allow', allow), ...nameRules('deny', block)];

		plans.push({ kind, projectId, defaultAction, rules });
	}

	return plans;
}

/** Pure translation of the legacy configuration into the scopes upstream stores. */
function buildScopePlans(data: LegacyData): {
	plans: ScopePlan[];
	warnings: string[];
	unrepresentableProjectAllowOverrides: string[];
} {
	const warnings: string[] = [];
	const unrepresentableProjectAllowOverrides: string[] = [];
	const buckets = bucketPolicies(data);

	if (data.globalDefault === 'block') {
		for (const [projectId, value] of [...data.projectDefaults].sort()) {
			if (value === 'allow') {
				unrepresentableProjectAllowOverrides.push(projectId);
				warnings.push(
					`Project ${projectId} overrode the global "block" default with "allow". ` +
						'Type availability policies cannot widen an instance "block" default via a bare project "allow" default; ' +
						'explicitly allow required node types on this project before dropping legacy governance data.',
				);
			}
		}
	}

	const plans = KINDS.flatMap((kind) => planKind(kind, buckets[kind], data));
	return { plans, warnings, unrepresentableProjectAllowOverrides };
}

/**
 * Copies the legacy node governance configuration into upstream type availability policies.
 *
 * Non-destructive during this release: legacy tables, `project.governanceDefaultBehavior`,
 * and legacy settings are intentionally kept intact so older fork instances running during
 * a rolling upgrade continue to work until drained, and so operators can inspect any
 * unrepresentable project-level overrides. Schedule destructive cleanup in the next release.
 *
 * Personal projects are skipped, because upstream only allows policies on team projects.
 * When a scope already exists for a kind and project, missing legacy rules are attached
 * to it so existing scopes do not lose legacy restrictions.
 */
export class MigrateNodeGovernanceToTypeAvailabilityPolicies1796300000000
	implements IrreversibleMigration
{
	async up(ctx: MigrationContext) {
		const schema = await this.detectLegacySchema(ctx);

		if (schema.policies || schema.projectColumn) {
			const data = await this.readLegacyData(ctx, schema);
			const { plans, warnings, unrepresentableProjectAllowOverrides } = buildScopePlans(data);
			warnings.forEach((warning) => ctx.logger.warn(`[${ctx.migrationName}] ${warning}`));

			await this.writePlans(ctx, plans);
			await this.logDiscardedRows(ctx, schema);

			if (unrepresentableProjectAllowOverrides.length > 0) {
				ctx.logger.warn(
					`[${ctx.migrationName}] Preserving legacy governance tables and settings; ` +
						`${unrepresentableProjectAllowOverrides.length} project(s) had an unrepresentable "allow" override over a global "block" default: ` +
						unrepresentableProjectAllowOverrides.join(', '),
				);
			}
		}
	}

	private async detectLegacySchema({ queryRunner, tablePrefix }: MigrationContext) {
		const hasTable = async (name: string) => await queryRunner.hasTable(`${tablePrefix}${name}`);

		const schema: LegacySchema = {
			policies: await hasTable(LEGACY_POLICY_TABLE),
			categories: await hasTable(LEGACY_CATEGORY_TABLE),
			categoryAssignments: await hasTable(LEGACY_CATEGORY_ASSIGNMENT_TABLE),
			projectAssignments: await hasTable(LEGACY_PROJECT_ASSIGNMENT_TABLE),
			accessRequests: await hasTable(LEGACY_ACCESS_REQUEST_TABLE),
			projectColumn: await queryRunner.hasColumn(`${tablePrefix}project`, LEGACY_PROJECT_COLUMN),
		};
		return schema;
	}

	private async readLegacyData(ctx: MigrationContext, schema: LegacySchema): Promise<LegacyData> {
		return {
			globalDefault: await this.readGlobalDefault(ctx),
			policies: schema.policies ? await this.readPolicies(ctx, schema) : [],
			categoryMembers:
				schema.categories && schema.categoryAssignments
					? await this.readCategoryMembers(ctx)
					: new Map(),
			projectDefaults: schema.projectColumn ? await this.readProjectDefaults(ctx) : new Map(),
		};
	}

	/** Mirrors the legacy service: anything but a JSON `"block"` means `allow`. */
	private async readGlobalDefault({ escape, runQuery, parseJson }: MigrationContext) {
		const rows = await runQuery<Array<{ key: string; value: string }>>(
			`SELECT ${escape.columnName('key')} AS ${escape.columnName('key')}, ${escape.columnName('value')} AS ${escape.columnName('value')}
			FROM ${escape.tableName('settings')}
			WHERE ${escape.columnName('key')} IN (:...keys)`,
			{ keys: LEGACY_SETTING_KEYS },
		);

		for (const key of LEGACY_SETTING_KEYS) {
			const row = rows.find((candidate) => candidate.key === key);
			if (!row) continue;

			try {
				return parseJson<unknown>(row.value) === 'block' ? 'block' : 'allow';
			} catch {
				return 'allow';
			}
		}

		return 'allow';
	}

	private async readPolicies(
		{ escape, runQuery, logger, migrationName }: MigrationContext,
		schema: LegacySchema,
	): Promise<LegacyPolicy[]> {
		const column = escape.columnName;
		const rows = await runQuery<Array<Record<string, unknown>>>(
			`SELECT ${column('id')}, ${column('policyType')}, ${column('scope')}, ${column('targetType')}, ${column('targetValue')}
			FROM ${escape.tableName(LEGACY_POLICY_TABLE)}
			ORDER BY ${column('createdAt')} ASC, ${column('id')} ASC`,
		);

		const projectIdsByPolicy = new Map<string, string[]>();
		if (schema.projectAssignments) {
			const assignments = await runQuery<Array<{ policyId: string; projectId: string }>>(
				`SELECT a.${column('policyId')} AS ${column('policyId')}, a.${column('projectId')} AS ${column('projectId')}
				FROM ${escape.tableName(LEGACY_PROJECT_ASSIGNMENT_TABLE)} a
				JOIN ${escape.tableName('project')} p ON p.${column('id')} = a.${column('projectId')}
				WHERE p.${column('type')} = 'team'
				ORDER BY a.${column('policyId')} ASC, a.${column('projectId')} ASC`,
			);
			for (const { policyId, projectId } of assignments) {
				projectIdsByPolicy.set(policyId, [...(projectIdsByPolicy.get(policyId) ?? []), projectId]);
			}
		}

		const policies: LegacyPolicy[] = [];
		for (const row of rows) {
			const { policyType, scope, targetType, targetValue } = row;
			const id = String(row.id);

			if (
				!isBehavior(policyType) ||
				(scope !== 'global' && scope !== 'projects') ||
				(targetType !== 'node' && targetType !== 'category') ||
				!isString(targetValue)
			) {
				logger.warn(`[${migrationName}] Skipping legacy policy ${id}: unrecognised values`);
				continue;
			}

			policies.push({
				policyType,
				scope,
				targetType,
				targetValue,
				projectIds: scope === 'projects' ? (projectIdsByPolicy.get(id) ?? []) : [],
			});
		}

		return policies;
	}

	private async readCategoryMembers({ escape, runQuery }: MigrationContext) {
		const column = escape.columnName;
		const rows = await runQuery<Array<{ slug: string; nodeType: string }>>(
			`SELECT c.${column('slug')} AS ${column('slug')}, a.${column('nodeType')} AS ${column('nodeType')}
			FROM ${escape.tableName(LEGACY_CATEGORY_ASSIGNMENT_TABLE)} a
			JOIN ${escape.tableName(LEGACY_CATEGORY_TABLE)} c ON c.${column('id')} = a.${column('categoryId')}
			ORDER BY c.${column('slug')} ASC, a.${column('nodeType')} ASC`,
		);

		const members = new Map<string, string[]>();
		for (const { slug, nodeType } of rows) {
			members.set(slug, [...(members.get(slug) ?? []), nodeType]);
		}
		return members;
	}

	private async readProjectDefaults({ escape, runQuery }: MigrationContext) {
		const column = escape.columnName;
		const rows = await runQuery<Array<{ id: string; behavior: unknown }>>(
			`SELECT ${column('id')} AS ${column('id')}, ${column(LEGACY_PROJECT_COLUMN)} AS behavior
			FROM ${escape.tableName('project')}
			WHERE ${column('type')} = 'team' AND ${column(LEGACY_PROJECT_COLUMN)} IS NOT NULL
			ORDER BY ${column('id')} ASC`,
		);

		const defaults = new Map<string, Behavior>();
		for (const { id, behavior } of rows) {
			if (isBehavior(behavior)) defaults.set(id, behavior);
		}
		return defaults;
	}

	private async writePlans(ctx: MigrationContext, plans: ScopePlan[]) {
		let written = 0;
		let merged = 0;

		for (const plan of plans) {
			const existingScope = await this.findExistingScope(ctx, plan);
			if (existingScope) {
				const added = await this.mergeMissingRulesIntoScope(ctx, existingScope, plan);
				if (added > 0) {
					merged++;
					ctx.logger.info(
						`[${ctx.migrationName}] Attached ${added} missing legacy rule(s) to the existing ${plan.kind} scope of ${plan.projectId ?? 'the instance'}`,
					);
				} else {
					ctx.logger.info(
						`[${ctx.migrationName}] Keeping the existing ${plan.kind} scope of ${plan.projectId ?? 'the instance'}`,
					);
				}
				continue;
			}

			const scopeId = generateNanoId();
			await this.insertPolicyDocument(ctx, scopeId, plan);
			written++;
		}

		ctx.logger.info(
			`[${ctx.migrationName}] Created ${written} type availability policy scope(s) and merged legacy rules into ${merged} existing scope(s)`,
		);
	}

	private async findExistingScope(
		{ escape, runQuery }: MigrationContext,
		plan: ScopePlan,
	): Promise<{ id: string; defaultAction: Action } | null> {
		const projectFilter =
			plan.projectId === null
				? `${escape.columnName('projectId')} IS NULL`
				: `${escape.columnName('projectId')} = :projectId`;

		const rows = await runQuery<Array<{ id: string; defaultAction?: Action }>>(
			`SELECT ${escape.columnName('id')}, ${escape.columnName('defaultAction')} FROM ${escape.tableName(SCOPE_TABLE)}
			WHERE ${escape.columnName('kind')} = :kind AND ${projectFilter}`,
			{ kind: plan.kind, projectId: plan.projectId },
		);
		if (rows.length === 0) return null;
		return {
			id: rows[0].id,
			defaultAction: rows[0].defaultAction ?? 'allow',
		};
	}

	/**
	 * Carries forward any legacy rules (especially deny rules) that are not already
	 * present on an existing scope, so pre-existing scopes do not silently lose legacy
	 * restrictions.
	 */
	private async mergeMissingRulesIntoScope(
		ctx: MigrationContext,
		existingScope: { id: string; defaultAction: Action },
		plan: ScopePlan,
	): Promise<number> {
		const { escape, runQuery, parseJson } = ctx;
		const column = escape.columnName;

		let versionBumped = false;
		if (
			(plan.defaultAction === 'deny' && existingScope.defaultAction !== 'deny') ||
			(plan.defaultAction === 'delegate' && existingScope.defaultAction === 'allow')
		) {
			await runQuery(
				`UPDATE ${escape.tableName(SCOPE_TABLE)}
				SET ${column('defaultAction')} = :defaultAction,
					${column('version')} = ${column('version')} + 1,
					${column('updatedBy')} = :updatedBy
				WHERE ${column('id')} = :id`,
				{ defaultAction: plan.defaultAction, updatedBy: UPDATED_BY, id: existingScope.id },
			);
			versionBumped = true;
			ctx.logger.warn(
				`[${ctx.migrationName}] Tightened existing ${plan.kind} scope of ${plan.projectId ?? 'the instance'} from defaultAction="${existingScope.defaultAction}" to "${plan.defaultAction}" to preserve legacy governance block default.`,
			);
		}

		if (plan.rules.length === 0) return 0;

		const existingAttachments = await runQuery<
			Array<{
				rules: string | Array<{ action?: string; selector?: { kind?: string; value?: string } }>;
				priority: number | string;
				isFloor?: boolean | number;
			}>
		>(
			`SELECT p.${column('rules')} AS rules, a.${column('priority')} AS priority, a.${column('isFloor')} AS ${column('isFloor')}
			FROM ${escape.tableName(ATTACHMENT_TABLE)} a
			JOIN ${escape.tableName(POLICY_TABLE)} p ON p.${column('id')} = a.${column('policyId')}
			WHERE a.${column('scopeId')} = :scopeId`,
			{ scopeId: existingScope.id },
		);

		const INT32_MIN = -2147483648;
		const INT32_MAX = 2147483647;
		const existingKeys = new Set<string>();
		let hasFloor = false;
		let minFloorPriority = 0;
		let hasNormal = false;
		let minNormalPriority = 0;
		let maxNormalPriority = -1;
		for (const row of existingAttachments) {
			const priority = Number(row.priority ?? 0);
			const isFloor = Boolean(row.isFloor);
			if (isFloor) {
				if (!hasFloor || priority < minFloorPriority) minFloorPriority = priority;
				hasFloor = true;
			} else {
				if (!hasNormal || priority < minNormalPriority) minNormalPriority = priority;
				if (!hasNormal || priority > maxNormalPriority) maxNormalPriority = priority;
				hasNormal = true;
			}
			const parsedRules = parseJson<
				Array<{ action?: string; selector?: { kind?: string; value?: string } }>
			>(row.rules);
			if (!Array.isArray(parsedRules)) continue;
			for (const rule of parsedRules) {
				if (rule?.action && rule.selector?.kind && rule.selector.value) {
					existingKeys.add(`${rule.action}:${rule.selector.kind}:${rule.selector.value}`);
				}
			}
		}

		const missingRules = plan.rules.filter(
			(rule) => !existingKeys.has(`${rule.action}:${rule.selector.kind}:${rule.selector.value}`),
		);
		if (missingRules.length === 0) return 0;

		const renumberTier = async (isFloor: boolean, startAt: number): Promise<number> => {
			const tierRows = await runQuery<Array<{ policyId: string; priority: number | string }>>(
				`SELECT ${column('policyId')} AS ${column('policyId')}, ${column('priority')} AS priority
				FROM ${escape.tableName(ATTACHMENT_TABLE)}
				WHERE ${column('scopeId')} = :scopeId AND ${column('isFloor')} = :isFloor
				ORDER BY ${column('priority')} ASC`,
				{ scopeId: existingScope.id, isFloor },
			);
			const finalEnd = startAt + tierRows.length - 1;
			const usedPriorities = new Set(tierRows.map((r) => Number(r.priority)));
			let nextTempHigh = finalEnd + 1;
			let nextTempLow = startAt - 1;

			const allocateTempPriority = (): number => {
				while (nextTempHigh <= INT32_MAX && usedPriorities.has(nextTempHigh)) {
					nextTempHigh++;
				}
				if (nextTempHigh <= INT32_MAX) {
					const slot = nextTempHigh;
					nextTempHigh++;
					return slot;
				}
				while (nextTempLow >= INT32_MIN && usedPriorities.has(nextTempLow)) {
					nextTempLow--;
				}
				if (nextTempLow >= INT32_MIN) {
					const slot = nextTempLow;
					nextTempLow--;
					return slot;
				}
				throw new Error(
					`[${ctx.migrationName}] Unable to allocate temporary priority slot within signed 32-bit bounds.`,
				);
			};

			// Move every row whose priority changes to a distinct, unused temporary slot outside
			// the final destination range [startAt, finalEnd] and within signed 32-bit bounds.
			for (let idx = 0; idx < tierRows.length; idx++) {
				const target = startAt + idx;
				const current = Number(tierRows[idx].priority);
				if (current === target) continue;

				const tempSlot = allocateTempPriority();
				await runQuery(
					`UPDATE ${escape.tableName(ATTACHMENT_TABLE)}
					SET ${column('priority')} = :nextPriority
					WHERE ${column('scopeId')} = :scopeId AND ${column('policyId')} = :policyId AND ${column('isFloor')} = :isFloor`,
					{
						nextPriority: tempSlot,
						scopeId: existingScope.id,
						policyId: tierRows[idx].policyId,
						isFloor,
					},
				);
				usedPriorities.delete(current);
				usedPriorities.add(tempSlot);
				tierRows[idx].priority = tempSlot;
			}

			for (let idx = 0; idx < tierRows.length; idx++) {
				const target = startAt + idx;
				const current = Number(tierRows[idx].priority);
				if (current === target) continue;

				await runQuery(
					`UPDATE ${escape.tableName(ATTACHMENT_TABLE)}
					SET ${column('priority')} = :nextPriority
					WHERE ${column('scopeId')} = :scopeId AND ${column('policyId')} = :policyId AND ${column('isFloor')} = :isFloor`,
					{
						nextPriority: target,
						scopeId: existingScope.id,
						policyId: tierRows[idx].policyId,
						isFloor,
					},
				);
			}
			return startAt + tierRows.length;
		};

		// Attach legacy deny rules ahead of existing attachments (in the floor tier if
		// floor attachments exist) so broader allows cannot shadow explicit legacy blocks;
		// attach legacy allows after existing normal attachments.
		const missingDenyRules = missingRules.filter((rule) => rule.action === 'deny');
		const missingAllowRules = missingRules.filter((rule) => rule.action !== 'deny');

		const attachRules = async (rules: PolicyRule[], priority: number, isFloor: boolean) => {
			if (rules.length === 0) return;
			const policyId = generateNanoId();
			await runQuery(
				`INSERT INTO ${escape.tableName(POLICY_TABLE)} (${column('id')}, ${column('kind')}, ${column('rules')}, ${column('updatedBy')})
				VALUES (:id, :kind, :rules, :updatedBy)`,
				{
					id: policyId,
					kind: plan.kind,
					rules: JSON.stringify(rules),
					updatedBy: UPDATED_BY,
				},
			);

			if (isFloor) {
				await runQuery(
					`INSERT INTO ${escape.tableName(ATTACHMENT_TABLE)} (${column('scopeId')}, ${column('policyId')}, ${column('priority')}, ${column('isFloor')})
					VALUES (:scopeId, :policyId, :priority, :isFloor)`,
					{ scopeId: existingScope.id, policyId, priority, isFloor: true },
				);
			} else {
				await runQuery(
					`INSERT INTO ${escape.tableName(ATTACHMENT_TABLE)} (${column('scopeId')}, ${column('policyId')}, ${column('priority')})
					VALUES (:scopeId, :policyId, :priority)`,
					{ scopeId: existingScope.id, policyId, priority },
				);
			}
		};

		if (missingDenyRules.length > 0) {
			if (hasFloor) {
				let denyPriority = minFloorPriority - 1;
				if (denyPriority < INT32_MIN) {
					await renumberTier(true, 1);
					denyPriority = 0;
				}
				await attachRules(missingDenyRules, denyPriority, true);
			} else {
				let denyPriority = hasNormal ? minNormalPriority - 1 : 0;
				if (denyPriority < INT32_MIN) {
					maxNormalPriority = (await renumberTier(false, 1)) - 1;
					denyPriority = 0;
				}
				await attachRules(missingDenyRules, denyPriority, false);
				if (!hasNormal) {
					maxNormalPriority = denyPriority;
					hasNormal = true;
				}
			}
		}

		if (missingAllowRules.length > 0) {
			let allowPriority = hasNormal ? maxNormalPriority + 1 : 0;
			if (allowPriority > INT32_MAX) {
				allowPriority = await renumberTier(false, 0);
			}
			await attachRules(missingAllowRules, allowPriority, false);
		}

		if (!versionBumped) {
			await runQuery(
				`UPDATE ${escape.tableName(SCOPE_TABLE)}
				SET ${column('version')} = ${column('version')} + 1,
					${column('updatedBy')} = :updatedBy
				WHERE ${column('id')} = :id`,
				{ updatedBy: UPDATED_BY, id: existingScope.id },
			);
		}

		return missingRules.length;
	}

	/** Document, scope and attachment together, in foreign key order. */
	private async insertPolicyDocument(ctx: MigrationContext, scopeId: string, plan: ScopePlan) {
		const { escape, runQuery } = ctx;
		const column = escape.columnName;
		const policyId = generateNanoId();
		const hasRules = plan.rules.length > 0;

		if (hasRules) {
			await runQuery(
				`INSERT INTO ${escape.tableName(POLICY_TABLE)} (${column('id')}, ${column('kind')}, ${column('rules')}, ${column('updatedBy')})
				VALUES (:id, :kind, :rules, :updatedBy)`,
				{
					id: policyId,
					kind: plan.kind,
					rules: JSON.stringify(plan.rules),
					updatedBy: UPDATED_BY,
				},
			);
		}

		await runQuery(
			`INSERT INTO ${escape.tableName(SCOPE_TABLE)} (${column('id')}, ${column('kind')}, ${column('projectId')}, ${column('defaultAction')}, ${column('updatedBy')})
			VALUES (:id, :kind, :projectId, :defaultAction, :updatedBy)`,
			{
				id: scopeId,
				kind: plan.kind,
				projectId: plan.projectId,
				defaultAction: plan.defaultAction,
				updatedBy: UPDATED_BY,
			},
		);

		if (hasRules) {
			await runQuery(
				`INSERT INTO ${escape.tableName(ATTACHMENT_TABLE)} (${column('scopeId')}, ${column('policyId')}, ${column('priority')})
				VALUES (:scopeId, :policyId, 0)`,
				{ scopeId, policyId },
			);
		}
	}

	private async logDiscardedRows(ctx: MigrationContext, schema: LegacySchema) {
		const { escape, runQuery, logger, migrationName } = ctx;

		if (schema.accessRequests) {
			const [{ count }] = await runQuery<Array<{ count: number | string }>>(
				`SELECT COUNT(*) AS count FROM ${escape.tableName(LEGACY_ACCESS_REQUEST_TABLE)}`,
			);
			if (Number(count) > 0) {
				logger.info(
					`[${migrationName}] Discarding ${count} node access request(s): upstream has no equivalent`,
				);
			}
		}

		if (schema.projectAssignments) {
			const column = escape.columnName;
			const [{ count }] = await runQuery<Array<{ count: number | string }>>(
				`SELECT COUNT(*) AS count FROM ${escape.tableName(LEGACY_PROJECT_ASSIGNMENT_TABLE)} a
				JOIN ${escape.tableName('project')} p ON p.${column('id')} = a.${column('projectId')}
				WHERE p.${column('type')} <> 'team'`,
			);
			if (Number(count) > 0) {
				logger.info(
					`[${migrationName}] Skipping ${count} personal-project policy assignment(s): personal projects follow the instance policy`,
				);
			}
		}
	}
}
