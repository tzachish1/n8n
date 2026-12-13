import { PrometheusMetricsConfig } from '@n8n/config';
import promClient from 'prom-client';
import { mock } from 'vitest-mock-extended';

import { PrometheusEventBusMetricsService } from '../event-bus-metrics.service';

import { MessageEventBus } from '@/eventbus/message-event-bus/message-event-bus';

vi.unmock('@/eventbus/message-event-bus/message-event-bus');

describe('PrometheusEventBusMetricsService with a real event bus and registry', () => {
	afterEach(() => {
		promClient.register.clear();
	});

	it('reuses the last explicit project for the same workflow across event types', async () => {
		const eventBus = new MessageEventBus(
			mock(),
			mock(),
			mock(),
			mock(),
			mock(),
			mock(),
			mock(),
			mock(),
		);
		const config = new PrometheusMetricsConfig();
		config.includeMessageEventBusMetrics = true;
		config.includeExecutionModeLabel = true;
		config.includeProjectIdLabel = true;
		new PrometheusEventBusMetricsService(eventBus, config).init();

		await eventBus.sendAuditEvent({
			eventName: 'n8n.audit.workflow.executed',
			payload: { workflowId: 'wf-1', projectId: 'proj-1', mode: 'webhook' },
		});
		await eventBus.sendWorkflowEvent({
			eventName: 'n8n.workflow.success',
			payload: { workflowId: 'wf-1', mode: 'webhook', projectId: '' },
		});
		await eventBus.sendWorkflowEvent({
			eventName: 'n8n.workflow.success',
			payload: { workflowId: 'wf-1', mode: 'webhook', projectId: 'proj-2' },
		});
		await eventBus.sendWorkflowEvent({
			eventName: 'n8n.workflow.success',
			payload: { workflowId: 'wf-1', mode: 'webhook' },
		});
		await eventBus.sendWorkflowEvent({
			eventName: 'n8n.workflow.success',
			payload: { workflowId: 'wf-2' },
		});

		const exposition = (await promClient.register.metrics()).split('\n');
		expect(exposition).toEqual(
			expect.arrayContaining([
				'n8n_audit_workflow_executed_total{execution_mode="webhook",project_id="proj-1"} 1',
				'n8n_workflow_success_total{execution_mode="webhook",project_id="proj-1"} 1',
				'n8n_workflow_success_total{execution_mode="webhook",project_id="proj-2"} 2',
				'n8n_workflow_success_total{execution_mode="unknown",project_id="unknown"} 1',
			]),
		);
	});
});
