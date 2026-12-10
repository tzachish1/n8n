import { isEnvFeatureEnabled, Logger } from '@n8n/backend-common';
import type { ModuleInterface } from '@n8n/decorators';
import { BackendModule } from '@n8n/decorators';
import { Container } from '@n8n/di';

@BackendModule({ name: 'sso-oidc', licenseFlag: 'feat:oidc', instanceTypes: ['main'] })
export class OidcModule implements ModuleInterface {
	async init() {
		await import('./oidc.controller.ee.js');

		const { OidcService } = await import('./oidc.service.ee.js');
		await Container.get(OidcService).init();

		// Resolver misses are only recoverable through the external resolvers this flag enables.
		if (isEnvFeatureEnabled('N8N_ENV_FEAT_DYNAMIC_CREDENTIALS')) {
			try {
				const { OidcWebhookSeederService } = await import(
					'./services/oidc-webhook-seeder.service.js'
				);
				const { DynamicCredentialService } = await import(
					'../dynamic-credentials.ee/services/dynamic-credential.service.js'
				);
				Container.get(DynamicCredentialService).setLazySeedProvider(
					Container.get(OidcWebhookSeederService),
				);
			} catch (error) {
				Container.get(Logger).warn(
					'OIDC lazy-seed: failed to register the webhook seeder; resolver misses surface unchanged',
					{ error: error instanceof Error ? error.message : String(error) },
				);
			}
		}
	}
}
