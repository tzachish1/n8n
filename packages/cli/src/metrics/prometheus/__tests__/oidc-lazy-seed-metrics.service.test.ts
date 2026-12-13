import type { EventService } from '@n8n/backend-services';
import type { Mock } from 'vitest';
import { mockInstance } from '@n8n/backend-test-utils';
import { PrometheusMetricsConfig } from '@n8n/config';
import { mock } from 'vitest-mock-extended';
import promClient from 'prom-client';

import { PrometheusOidcLazySeedMetricsService } from '../oidc-lazy-seed-metrics.service';

vi.mock('prom-client');

describe('PrometheusOidcLazySeedMetricsService', () => {
	const config = mockInstance(PrometheusMetricsConfig, {
		prefix: 'n8n_',
	});
	const eventService = mock<EventService>();
	let service: PrometheusOidcLazySeedMetricsService;
	let mockCounterInc: Mock;

	function getEventHandler(eventName: string) {
		return eventService.on.mock.calls.find((c) => c[0] === eventName)?.[1];
	}

	beforeEach(() => {
		Object.assign(config, { prefix: 'n8n_' });
		service = new PrometheusOidcLazySeedMetricsService(config, eventService);
		mockCounterInc = vi.fn();
		promClient.Counter.prototype.inc = mockCounterInc;
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('should always be enabled', () => {
		expect(service.enabled).toBe(true);
	});

	it('should register oidc_lazy_seed_attempts_total with result and reason labels', () => {
		service.init();

		expect(promClient.Counter).toHaveBeenCalledWith({
			name: 'n8n_oidc_lazy_seed_attempts_total',
			help: 'Total number of OIDC webhook lazy-seed attempts, labelled by outcome.',
			labelNames: ['result', 'reason'],
		});
	});

	it('should pre-seed the success series at 0', () => {
		service.init();

		expect(mockCounterInc).toHaveBeenCalledWith({ result: 'seeded', reason: 'success' }, 0);
	});

	it('should count a seeded attempt', () => {
		service.init();
		const handler = getEventHandler('oidc-graph-token-lazy-seeded');
		vi.clearAllMocks();

		expect(handler).toBeDefined();
		handler!({});

		expect(mockCounterInc).toHaveBeenCalledWith({ result: 'seeded', reason: 'success' }, 1);
	});

	it('should count a skipped attempt by reason', () => {
		service.init();
		const handler = getEventHandler('oidc-graph-token-lazy-seed-skipped');
		vi.clearAllMocks();

		expect(handler).toBeDefined();
		handler!({ reason: 'lazy_seed_negative_cache_hit' });

		expect(mockCounterInc).toHaveBeenCalledWith(
			{ result: 'skipped', reason: 'lazy_seed_negative_cache_hit' },
			1,
		);
	});

	it('should count a failed attempt', () => {
		service.init();
		const handler = getEventHandler('oidc-graph-token-lazy-seed-failed');
		vi.clearAllMocks();

		expect(handler).toBeDefined();
		handler!({});

		expect(mockCounterInc).toHaveBeenCalledWith(
			{ result: 'failed', reason: 'obo_or_persist_error' },
			1,
		);
	});
});
