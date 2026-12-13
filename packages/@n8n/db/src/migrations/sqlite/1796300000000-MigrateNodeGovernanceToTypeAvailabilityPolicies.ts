import { MigrateNodeGovernanceToTypeAvailabilityPolicies1796300000000 as BaseMigration } from '../common/1796300000000-MigrateNodeGovernanceToTypeAvailabilityPolicies';

/**
 * SQLite variant: dropping a column recreates the `project` table, and many tables reference it
 * with CASCADE, so foreign keys stay off.
 */
export class MigrateNodeGovernanceToTypeAvailabilityPolicies1796300000000 extends BaseMigration {
	withFKsDisabled = true as const;
}
