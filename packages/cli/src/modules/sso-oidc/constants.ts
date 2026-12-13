import type { OidcSeedSource } from '@n8n/api-types';

export const OIDC_PREFERENCES_DB_KEY = 'features.oidc';
export const OIDC_LOGIN_ENABLED = 'sso.oidc.loginEnabled';
export const OIDC_CLIENT_SECRET_REDACTED_VALUE =
	'__n8n_CLIENT_SECRET_VALUE_e5362baf-c777-4d57-a609-6eaf1f9e87f6';

/**
 * Cookie holding the encrypted OIDC ID token of the current session. Its
 * presence marks the session as OIDC-established and provides the
 * `id_token_hint` required for OIDC RP-Initiated Logout.
 */
export const OIDC_ID_TOKEN_COOKIE_NAME = 'n8n-oidc-id-token';

/**
 * Marker stored with the ID token inside the encrypted cookie value. Only a
 * value that carries it is used as an `id_token_hint`.
 */
export const OIDC_ID_TOKEN_PURPOSE = 'oidc-id-token';

/**
 * Browsers reject cookies above ~4096 bytes (name + value + attributes),
 * so leave a safety margin. Oversized ID tokens simply skip the cookie and
 * sign-out degrades to a local (n8n-only) logout.
 */
export const OIDC_ID_TOKEN_COOKIE_MAX_BYTES = 3800;

/** `oidcSeedSource` of a credential resolver that opted in to OIDC Graph seeding. */
export const OIDC_SEED_SOURCE: OidcSeedSource = 'oidc';

/**
 * Delegated Microsoft Graph OAuth2 credential types that can consume tokens
 * produced by the OIDC On-Behalf-Of Graph seeder. Excludes app-only
 * client-credentials types and non-Graph SaaS credentials.
 */
export const GRAPH_DELEGATED_CREDENTIAL_TYPES = new Set<string>([
	'microsoftOAuth2Api',
	'microsoftOutlookOAuth2Api',
	'microsoftTeamsOAuth2Api',
	'microsoftTeamsManagerOAuth2Api',
	'microsoftOneDriveOAuth2Api',
	'microsoftSharePointOAuth2Api',
	'microsoftExcelOAuth2Api',
	'microsoftToDoOAuth2Api',
	'microsoftGraphSecurityOAuth2Api',
	'microsoftEntraOAuth2Api',
	'microsoftWorkIqOAuth2Api',
]);
