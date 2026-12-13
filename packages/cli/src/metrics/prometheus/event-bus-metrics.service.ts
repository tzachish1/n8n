import { PrometheusMetricsConfig } from '@n8n/config';
import { Service } from '@n8n/di';
import { LRUCache } from 'lru-cache';
import { EventMessageTypeNames } from 'n8n-workflow';
import promClient, { Counter } from 'prom-client';

import type { EventMessageTypes } from '@/eventbus';
import { MessageEventBus } from '@/eventbus/message-event-bus/message-event-bus';

import type { PrometheusMetricsCollector } from './base';

type WorkflowMetricPayload = {
	workflowId?: string | null;
	workflowName?: string;
	mode?: unknown;
	projectId?: unknown;
};

/**
 * Creates per-event Prometheus counters driven by MessageEventBus events.
 * Counter names and labels are derived from event name and type (workflow, node, audit).
 */
@Service()
export class PrometheusEventBusMetricsService implements PrometheusMetricsCollector {
	private readonly countersByEventName = new Map<string, Counter<string>>();

	// Older or partial execution events may omit the project even after a related event carries it.
	private workflowProjectCache?: LRUCache<string, string>;

	constructor(
		private readonly eventBus: MessageEventBus,
		private readonly config: PrometheusMetricsConfig,
	) {}

	get enabled(): boolean {
		return this.config.includeMessageEventBusMetrics;
	}

	init() {
		this.eventBus.on('metrics.eventBus.event', (event: EventMessageTypes) => {
			const labels = this.toLabels(event);
			this.toCounter(event.eventName, labels)?.inc(labels, 1);
		});
	}

	private toCounter(eventName: string, labels: Record<string, string>): Counter | undefined {
		if (!this.countersByEventName.has(eventName)) {
			const metricName = this.toMetricName(eventName);

			if (metricName) {
				const counter = new promClient.Counter({
					name: metricName,
					help: `Total number of ${eventName} events.`,
					labelNames: Object.keys(labels),
				});
				this.countersByEventName.set(eventName, counter);
			}
		}

		return this.countersByEventName.get(eventName);
	}

	private toMetricName(eventName: string): string | null {
		const metricName = `${this.config.prefix}${eventName.replace('n8n.', '').replace(/\./g, '_')}_total`;

		if (promClient.validateMetricName(metricName)) {
			return metricName;
		}
		return null;
	}

	private toLabels(event: EventMessageTypes): Record<string, string> {
		const { __type, eventName, payload } = event;

		switch (__type) {
			case EventMessageTypeNames.audit:
				if (eventName.startsWith('n8n.audit.user.credentials')) {
					return this.config.includeCredentialTypeLabel
						? {
								credential_type: String(
									(event.payload.credentialType ?? 'unknown').replace(/\./g, '_'),
								),
							}
						: {};
				}

				if (eventName === 'n8n.audit.workflow.executed') {
					return this.buildWorkflowLabels(payload);
				}
				if (eventName.startsWith('n8n.audit.workflow')) {
					return this.buildBaseWorkflowLabels(payload);
				}
				break;

			case EventMessageTypeNames.node: {
				const nodeLabels: Record<string, string> = this.buildWorkflowLabels(payload);

				if (this.config.includeNodeTypeLabel) {
					nodeLabels.node_type = String(
						(payload.nodeType ?? 'unknown').replace('n8n-nodes-', '').replace(/\./g, '_'),
					);
				}

				return nodeLabels;
			}

			case EventMessageTypeNames.workflow:
				return this.buildWorkflowLabels(payload);
		}

		return {};
	}

	private buildWorkflowLabels(payload: WorkflowMetricPayload = {}): Record<string, string> {
		const labels = this.buildBaseWorkflowLabels(payload);
		if (this.config.includeExecutionModeLabel) {
			labels.execution_mode =
				typeof payload.mode === 'string' && payload.mode ? payload.mode : 'unknown';
		}
		if (this.config.includeProjectIdLabel) {
			const { workflowId } = payload;
			const projectId = typeof payload.projectId === 'string' ? payload.projectId : '';
			if (workflowId && projectId) {
				const cache = (this.workflowProjectCache ??= new LRUCache({ max: 10_000 }));
				cache.set(workflowId, projectId);
			}
			labels.project_id =
				projectId || (workflowId && this.workflowProjectCache?.get(workflowId)) || 'unknown';
		}
		return labels;
	}

	private buildBaseWorkflowLabels(
		payload: {
			workflowId?: unknown;
			workflowName?: unknown;
		} = {},
	): Record<string, string> {
		const labels: Record<string, string> = {};
		if (this.config.includeWorkflowIdLabel) {
			labels.workflow_id = typeof payload.workflowId === 'string' ? payload.workflowId : 'unknown';
		}
		if (this.config.includeWorkflowNameLabel) {
			labels.workflow_name =
				typeof payload.workflowName === 'string' ? payload.workflowName : 'unknown';
		}
		return labels;
	}
}
