import { trackStore } from '#/modules/Arrangement/stores';
import { undoHistoryStore } from '#/modules/Command/stores';
import { executeVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';

import { compileAgentActionExecution } from '../compileAgentActionExecution';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { metricGoalStateCodec } from '../metricGoalStateCodec';
import { prepareMetricGoalPreview } from '../prepareMetricGoalPreview';

import { RUN_ID } from './comparativeRequestsFixture';
import { type ComparativePreviewScenario } from './comparativeRequestsPreviewScenarioFixture';
import { assertEqualValue, assertLength, assertMatchesObject, assertSameValue } from './planWithMeasurementsAssertions';

export async function verifyScheduledFreshProof(scenario: ComparativePreviewScenario): Promise<void> {
    const { planned, context, prompt, revision, before } = scenario;
    const first = compileAgentActionExecution({
        actions: planned.actions,
        actionCommandGraph: planned.actionCommandGraph,
        actionLabels: planned.actions.map((action) => action.type),
        context,
        intent: prompt,
        projectRevision: revision,
        runId: RUN_ID,
        group: { groupId: 'metric-schedule-first', groupLabel: prompt },
        requiresConfirmation: false,
        metricGoalState: planned.metricGoalState,
        schedulePosition: 1,
    });
    const firstState = metricGoalStateCodec(first.metricGoalState);
    assertSameValue(firstState?.binding?.schedulePosition, 1);
    assertLength(firstState?.proofs, 1);
    assertMatchesObject(
        evaluateMetricGoalAdmission({
            state: firstState,
            commandBatch: first.commandBatch,
            currentRevision: revision,
        }),
        { status: 'verified' }
    );
    const next = compileAgentActionExecution({
        actions: planned.actions,
        actionCommandGraph: planned.actionCommandGraph,
        actionLabels: planned.actions.map((action) => action.type),
        context,
        intent: prompt,
        projectRevision: revision,
        runId: RUN_ID,
        group: { groupId: 'metric-schedule-next', groupLabel: prompt },
        requiresConfirmation: false,
        metricGoalState: first.metricGoalState,
        schedulePosition: 2,
    });
    const nextState = metricGoalStateCodec(next.metricGoalState);
    assertEqualValue(nextState?.authorities, firstState?.authorities);
    assertSameValue(nextState?.binding?.schedulePosition, 2);
    assertEqualValue(nextState?.proofs, []);
    assertSameValue(next.requiresConfirmation, true);
    assertSameValue((await executeVersionedCommandBatchEnvelope(next.commandBatch)).status, 'rejected');
    if (nextState === null) {
        throw new Error('Expected the later batch to retain its frozen goal.');
    }
    const refreshed = await prepareMetricGoalPreview({
        state: nextState,
        commandBatch: next.commandBatch,
        context,
        prompt,
        runId: RUN_ID,
    });
    assertSameValue(refreshed.state.binding?.schedulePosition, 2);
    assertLength(refreshed.state.proofs, 1);
    assertMatchesObject(
        evaluateMetricGoalAdmission({
            state: refreshed.state,
            commandBatch: next.commandBatch,
            currentRevision: revision,
        }),
        { status: 'verified' }
    );
    assertEqualValue(trackStore.value, before.tracks);
    assertEqualValue(undoHistoryStore.value, before.undo);
}
