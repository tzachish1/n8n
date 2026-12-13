import { Config, Env, Nested } from '../decorators';

@Config
class SamlConfig {
	/** Whether SAML-based single sign-on is enabled. */
	@Env('N8N_SSO_SAML_LOGIN_ENABLED')
	loginEnabled: boolean = false;

	/** Label shown on the login button for SAML (for example, "Sign in with SAML"). */
	@Env('N8N_SSO_SAML_LOGIN_LABEL')
	loginLabel: string = '';
}

@Config
class OidcConfig {
	/** Whether OIDC-based single sign-on is enabled. */
	@Env('N8N_SSO_OIDC_LOGIN_ENABLED')
	loginEnabled: boolean = false;

	/**
	 * Space-separated `scope` for the Microsoft On-Behalf-Of (OBO) exchange that seeds
	 * Graph credentials. Empty means `https://graph.microsoft.com/.default` (the
	 * admin-consented set); `offline_access` is appended automatically. Sent only on
	 * the server-side OBO request, never on the OIDC authorization URL, so it cannot
	 * collide with the provisioning scope.
	 */
	@Env('N8N_SSO_OIDC_GRAPH_SCOPES')
	graphScopes: string = '';

	/** Whether a successful OIDC login seeds opted-in Graph credentials via OBO. */
	@Env('N8N_SSO_OIDC_GRAPH_AUTO_SEED_ENABLED')
	graphAutoSeedEnabled: boolean = false;

	/**
	 * Whether OBO and seed failures are logged without blocking login. Keep `true` in
	 * production so a resolver outage cannot lock users out of n8n.
	 */
	@Env('N8N_SSO_OIDC_GRAPH_SEED_FAIL_OPEN')
	graphSeedFailOpen: boolean = true;

	/**
	 * Whether a resolver miss for a webhook bearer triggers an OBO exchange and seed
	 * before resolution is retried once. Widens who can mint Graph tokens from OIDC
	 * users to any caller with a valid bearer for the n8n app registration.
	 */
	@Env('N8N_SSO_OIDC_GRAPH_LAZY_SEED_ENABLED')
	graphLazySeedEnabled: boolean = false;

	/** Whether a lazy seed for an unknown subject provisions an n8n user just in time. */
	@Env('N8N_SSO_OIDC_GRAPH_LAZY_SEED_PROVISION_USER')
	graphLazySeedProvisionUser: boolean = true;

	/**
	 * How long (ms) a failed lazy seed for a `(subject, credentialId)` pair
	 * short-circuits retries, so a misbehaving caller cannot hammer the IdP.
	 */
	@Env('N8N_SSO_OIDC_GRAPH_LAZY_SEED_NEGATIVE_CACHE_TTL_MS')
	graphLazySeedNegativeCacheTtlMs: number = 60_000;
}

@Config
class LdapConfig {
	/** Whether LDAP-based single sign-on is enabled. */
	@Env('N8N_SSO_LDAP_LOGIN_ENABLED')
	loginEnabled: boolean = false;

	/** Label shown on the login button for LDAP (for example, "Sign in with LDAP"). */
	@Env('N8N_SSO_LDAP_LOGIN_LABEL')
	loginLabel: string = '';
}

@Config
class ProvisioningConfig {
	/** Whether to set the user's instance role from an SSO claim during login. */
	@Env('N8N_SSO_SCOPES_PROVISION_INSTANCE_ROLE')
	scopesProvisionInstanceRole: boolean = false;

	/** Whether to set project–role mappings from an SSO claim during login. */
	@Env('N8N_SSO_SCOPES_PROVISION_PROJECT_ROLES')
	scopesProvisionProjectRoles: boolean = false;

	/** Name of the OAuth scope to request for SSO provisioning. */
	@Env('N8N_SSO_SCOPES_NAME')
	scopesName: string = 'n8n';

	/**
	 * Name of the SSO claim that contains the user's instance role (for provisioning).
	 * Defaults to `n8n_instance_role`. Set to `roles` when using Azure Entra App Roles.
	 */
	@Env('N8N_SSO_SCOPES_INSTANCE_ROLE_CLAIM_NAME')
	scopesInstanceRoleClaimName: string = 'n8n_instance_role';

	/** Name of the SSO claim that contains project–role mappings (for provisioning). */
	@Env('N8N_SSO_SCOPES_PROJECTS_ROLES_CLAIM_NAME')
	scopesProjectsRolesClaimName: string = 'n8n_projects';

	/**
	 * Whether to use expression-based role mapping rules instead of direct SSO claim
	 * provisioning. The two are mutually exclusive, and which scopes the rules cover follows
	 * from the rules themselves rather than from N8N_SSO_USER_ROLE_PROVISIONING.
	 */
	@Env('N8N_SSO_SCOPES_USE_EXPRESSION_MAPPING')
	scopesUseExpressionMapping: boolean = false;
}

@Config
export class SsoConfig {
	/** Whether to automatically create user accounts when someone signs in via SSO for the first time. */
	@Env('N8N_SSO_JUST_IN_TIME_PROVISIONING')
	justInTimeProvisioning: boolean = true;

	/** Whether the login screen redirects directly to SSO instead of showing email/password. */
	@Env('N8N_SSO_REDIRECT_LOGIN_TO_SSO')
	redirectLoginToSso: boolean = true;

	@Nested
	saml: SamlConfig;

	@Nested
	oidc: OidcConfig;

	@Nested
	ldap: LdapConfig;

	@Nested
	provisioning: ProvisioningConfig;
}
