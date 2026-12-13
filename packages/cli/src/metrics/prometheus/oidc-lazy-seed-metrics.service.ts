import { EventService } from '@n8n/backend-services';
import { PrometheusMetricsConfig } from '@n8n/config';
import { Service } from '@n8n/di';
import promClient from 'prom-client';

import type { PrometheusMetricsCollector } from './base';

/**
 * Tracks OIDC webhook lazy-seed outcomes. Always enabled.
 *
 * Registers:
 * - `n8n_oidc_lazy_seed_attempts_total{result, reason}` — `result` is `seeded`,
 *   `skipped` or `failed`; `reason` is the skip code, or `success` once seeded
 */
@Service()
export class PrometheusOidcLazySeedMetricsService implements PrometheusMetricsCollector {
	constructor(
		private readonly config: PrometheusMetricsConfig,
		private readonly eventService: EventService,
	) {}

	get enabled(): boolean {
		return true;
	}

	init() {
		const attemptsTotal = new promClient.Counter({
			name: `${this.config.prefix}oidc_lazy_seed_attempts_total`,
			help: 'Total number of OIDC webhook lazy-seed attempts, labelled by outcome.',
			labelNames: ['result', 'reason'],
		});
		attemptsTotal.inc({ result: 'seeded', reason: 'success' }, 0);

		this.eventService.on('oidc-graph-token-lazy-seeded', () => {
			attemptsTotal.inc({ result: 'seeded', reason: 'success' }, 1);
		});

		this.eventService.on('oidc-graph-token-lazy-seed-skipped', ({ reason }) => {
			attemptsTotal.inc({ result: 'skipped', reason }, 1);
		});

		this.eventService.on('oidc-graph-token-lazy-seed-failed', () => {
			attemptsTotal.inc({ result: 'failed', reason: 'obo_or_persist_error' }, 1);
		});
	}
}
