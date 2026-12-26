import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createTrack, getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { parseVersionedCommandBatchEnvelope } from '#/modules/Command/useCases';
import { captureProjectIdentity, captureProjectRevision } from '#/modules/CrdtDocument/useCases';
import { digest } from '#/utils/canonicalDigest';

import { getCreativeSelectionSnapshot } from '../../models/CreativeInterpretation';
import { bindMetricGoalsToBatch } from '../bindMetricGoalsToBatch';
import { compilePlannedActionCommandBatch } from '../compilePlannedActionCommandBatch';
import { digestCommandBatchContent } from '../digestCommandBatchContent';
import { evaluateMetricGoalAdmission } from '../evaluateMetricGoalAdmission';
import { getProjectContext } from '../getProjectContext';
import { type MetricGoal, type MetricGoalState, type MetricRequestAuthority } from '../metricGoalContractTypes';
import { metricGoalStateCodec } from '../metricGoalStateCodec';

import { configureMetricGoalProject } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();

export function metricGuardFixture() {
    const bass = createTrack({ id: 'bass', name: 'Bass', kind: 'audio' });
    bass.clips = [
        {
            id: 'clip',
            trackId: 'bass',
            name: 'Clip',
            type: 'audio',
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ffffff',
            locked: false,
            muted: false,
        },
    ];
    configureMetricGoalProject({
        label: 'metric guard contracts',
        tracks: [bass, createTrack({ id: 'drums', name: 'Drums', kind: 'audio' })],
        sections: [],
    });
    const prompt = 'Make Bass brighter than Drums';
    const revision = captureProjectRevision();
    const context = getProjectContext();
    const range = { startBeat: 0, endBeat: 4, sectionId: null };
    const selection = getCreativeSelectionSnapshot(context);
    const requestDigest = digest(prompt);
    const projectId = captureProjectIdentity();

    function makeAuthority(
        authorityId: string,
        kind: MetricRequestAuthority['kind'],
        goals: readonly MetricGoal[]
    ): MetricRequestAuthority {
        return {
            schemaVersion: 1,
            authorityId,
            origin: 'configured-joint-intake',
            callId: authorityId,
            turn: 1,
            catalogId: 'fixture-metric-catalog',
            requestDigest,
            revision,
            projectId,
            selection,
            kind,
            goals,
            creativeAuthority: null,
        };
    }

    const admittedAuthority = makeAuthority('intake', 'comparative', [
        {
            goalId: 'goal-bass-brighter',
            stepId: 'overall',
            metricId: 'spectralCentroid',
            band: null,
            targetIds: ['bass'],
            referenceTargetIds: ['drums'],
            range,
            relation: 'greater-than-current',
            targetValue: null,
            tolerance: 0,
            source: { kind: 'policy', policyId: 'spectral-centroid-comparison-v1' },
        },
    ]);
    const opposedAuthority = makeAuthority('opposed', 'comparative', [
        {
            goalId: 'goal-bass-darker',
            stepId: 'overall',
            metricId: 'spectralCentroid',
            band: null,
            targetIds: ['bass'],
            referenceTargetIds: ['drums'],
            range,
            relation: 'less-than-current',
            targetValue: null,
            tolerance: 0,
            source: { kind: 'policy', policyId: 'spectral-centroid-comparison-v1' },
        },
    ]);
    const opposedOtherAxisAuthority = makeAuthority('other-axis', 'comparative', [
        {
            goalId: 'goal-drums-darker',
            stepId: 'overall',
            metricId: 'spectralCentroid',
            band: null,
            targetIds: ['drums'],
            referenceTargetIds: ['bass'],
            range,
            relation: 'less-than-current',
            targetValue: null,
            tolerance: 0,
            source: { kind: 'policy', policyId: 'spectral-centroid-comparison-v1' },
        },
    ]);
    const masterAuthority = makeAuthority('master', 'comparative', [
        {
            goalId: 'goal-master-brighter',
            stepId: 'overall',
            metricId: 'spectralCentroid',
            band: null,
            targetIds: ['master'],
            referenceTargetIds: ['bass'],
            range,
            relation: 'greater-than-current',
            targetValue: null,
            tolerance: 0,
            source: { kind: 'policy', policyId: 'spectral-centroid-comparison-v1' },
        },
    ]);
    const recipeCatalog = getMixRecipeCatalog();
    const bassWarm = recipeCatalog.recipes.find((entry) => entry.id === 'bass-warm');
    if (bassWarm === undefined) {
        throw new Error('Expected bass-warm recipe in catalog');
    }
    const recipeAuthority = makeAuthority('recipe', 'perceptual', [
        {
            goalId: 'goal-bass-warm',
            stepId: 'recipe:bass-warm:bass',
            metricId: 'spectralCentroid',
            band: null,
            targetIds: ['bass'],
            referenceTargetIds: [],
            range,
            relation: 'decrease',
            targetValue: null,
            tolerance: 0,
            source: {
                kind: 'recipe',
                recipeId: bassWarm.id,
                catalogVersion: recipeCatalog.version,
                recipeDigest: digest(bassWarm),
                expectationIndex: 1,
            },
        },
    ]);

    const commandBatch = compilePlannedActionCommandBatch({
        actions: [
            { type: 'setTrackGain', payload: { trackId: 'bass', gain: 0.8, expectedGain: 1 } },
            { type: 'setTrackGain', payload: { trackId: 'drums', gain: 0.8, expectedGain: 1 } },
        ],
        actionLabels: ['Bass', 'Drums'],
        autoCommit: false,
        context,
        group: { groupId: 'guard', groupLabel: prompt },
        intent: prompt,
        projectRevision: revision,
        runId: 'guard',
    }).commandBatch;
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status !== 'valid') {
        throw new Error(parsed.reason);
    }
    const initial: MetricGoalState = {
        schemaVersion: 1,
        authorities: [admittedAuthority],
        steps: [
            {
                stepId: 'overall',
                commandCount: parsed.envelope.commands.length,
                operationTypes: parsed.envelope.commands.map((command) => command.operation),
                recipePrefixHash: null,
            },
        ],
        proofs: [],
        binding: null,
    };
    const bound = bindMetricGoalsToBatch({ commandBatch, state: initial });
    if (!bound.binding) {
        throw new Error('Expected binding');
    }
    const metric = (value: number) => ({
        status: 'measured' as const,
        metricVersion: 1 as const,
        unit: 'hertz',
        value,
        confidence: 'exact' as const,
    });
    const targets = ['bass', 'drums'].map((targetId) => ({
        targetId,
        targetKind: 'track' as const,
        baseline: { spectralCentroid: metric(targetId === 'bass' ? 900 : 700) },
        preview: { spectralCentroid: metric(targetId === 'bass' ? 1000 : 700) },
        deltas: {},
    }));
    const artifact = { route: 'isolated-subgraph' as const, artifact: { contentAddress: 'audio' } };
    const state: MetricGoalState = {
        ...bound,
        proofs: [
            {
                receiptDigest: 'receipt',
                preview: {
                    provenance: {
                        origin: 'planner',
                        callId: 'measurement',
                        turn: 2,
                        runId: 'guard',
                        targets: targets.map(({ targetId }) => ({ targetId, baseline: artifact, preview: artifact })),
                    },
                    scope: { kind: 'tracks', ids: ['bass', 'drums'] },
                    range: { startBeat: range.startBeat, endBeat: range.endBeat, sectionId: range.sectionId },
                    targets,
                    batchContentHash: bound.binding.contentHash,
                    revision,
                },
            },
        ],
    };
    function bind(value: MetricGoalState) {
        const rebound = bindMetricGoalsToBatch({ commandBatch, state: value });
        const decoded = metricGoalStateCodec(JSON.stringify(rebound));
        if (!decoded) {
            throw new Error('Codec refused fixture');
        }
        return decoded;
    }
    function evaluate(value: MetricGoalState) {
        return evaluateMetricGoalAdmission({ state: value, commandBatch, currentRevision: revision });
    }
    const firstCommands = parsed.envelope.commands.slice(0, 1);
    const firstIds = new Set(firstCommands.map((command) => command.commandId));
    const firstHash = digestCommandBatchContent({
        ...parsed.envelope,
        commands: firstCommands,
        batchLocalBindings: parsed.envelope.batchLocalBindings.filter((entry) => firstIds.has(entry.producerCommandId)),
    });
    return {
        state: bind(state),
        bind,
        evaluate,
        opposed: opposedAuthority,
        opposedOtherAxis: opposedOtherAxisAuthority,
        master: masterAuthority,
        recipe: recipeAuthority,
        firstHash,
        operations: parsed.envelope.commands.map((command) => command.operation),
    };
}
