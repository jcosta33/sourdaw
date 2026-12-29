import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearAgentMeasurementArtifacts } from '#/modules/AudioRendering/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    resetActionReplayAuthority,
    parseVersionedCommandBatchEnvelope,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { digest } from '#/utils/canonicalDigest';

import { getCreativeSelectionSnapshot } from '../../models/CreativeInterpretation';
import { chatStore } from '../../stores/chatStore';
import { clearPendingActionConfirmations } from '../../stores/pendingActionConfirmationStore';
import { agentRunLifecycle } from '../agentRunLifecycle';
import { bindMetricGoalsToBatch } from '../bindMetricGoalsToBatch';
import { getProjectContext } from '../getProjectContext';
import { type MetricRequestAuthority } from '../metricGoalContractTypes';

import {
    configureAiWorkflowCommandPreflightFixture,
    resetAiWorkflowCommandPreflightFixture,
} from './aiWorkflowCommandPreflightFixture';

/**
 * jsdom has no Web Audio buffers, while a measurement copies each range it reads out of a wider
 * render into a buffer of its own. This stands in with the native constructor's channel contract.
 */
class MetricGoalWindowBuffer {
    readonly sampleRate: number;
    readonly length: number;
    readonly numberOfChannels: number;
    readonly duration: number;
    private readonly channels: Float32Array[];

    constructor(options: AudioBufferOptions) {
        this.sampleRate = options.sampleRate;
        this.length = options.length;
        this.numberOfChannels = options.numberOfChannels ?? 1;
        this.duration = options.length / options.sampleRate;
        this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(options.length));
    }

    getChannelData(channel: number): Float32Array {
        const data = this.channels[channel];
        if (data === undefined) {
            throw new RangeError('Unknown audio channel.');
        }
        return data;
    }

    copyFromChannel(destination: Float32Array, channel: number, offset = 0): void {
        destination.set(this.getChannelData(channel).subarray(offset, offset + destination.length));
    }

    copyToChannel(source: Float32Array, channel: number, offset = 0): void {
        this.getChannelData(channel).set(source.subarray(0, this.length - offset), offset);
    }
}

/** jsdom has no `AudioBuffer`; a measured window is copied out of its render into one of these. */
export function provideMetricGoalWindowBuffers(): void {
    if (typeof globalThis.AudioBuffer === 'undefined') {
        Object.defineProperty(globalThis, 'AudioBuffer', {
            configurable: true,
            writable: true,
            value: MetricGoalWindowBuffer,
        });
    }
}

/** Shared real compiler/CRDT/Command harness; callers replace only configured provider/audio ports. */
export function configureMetricGoalProject(input: {
    tracks: NonNullable<typeof trackStore.value>['tracks'];
    sections: NonNullable<typeof markerStore.value>['sections'];
    label: string;
    tempo?: number;
}): void {
    provideMetricGoalWindowBuffers();
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    chatStore.set({ messages: [], isGenerating: false, enableReasoning: true, chatMode: 'prompt' });
    configureAiWorkflowCommandPreflightFixture();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority(input.label);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    setArrangementEventBus({ emit: () => Promise.resolve() });
    clearUndoHistory();
    resetActionReplayAuthority();
    trackStore.set({ tracks: input.tracks, selectedTrackId: null, ghostClips: [] });
    markerStore.set({ markers: [], sections: input.sections });
    transportStore.set({ ...defaultTransportState, tempo: input.tempo ?? 120 });
    flushAutomergeStorageWrites();
    clearAgentMeasurementArtifacts();
}

export function resetMetricGoalProject(): void {
    clearPendingActionConfirmations();
    agentRunLifecycle.clear();
    clearAgentMeasurementArtifacts();
    resetAiWorkflowCommandPreflightFixture();
    clearHandlerRegistry();
    clearUndoHistory();
    resetActionReplayAuthority();
    markerStore.set({ markers: [], sections: [] });
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    projectStore.set(structuredClone(defaultProjectStoreState));
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
}

/** Full native AudioBuffer shape consumed by actual production metering. */
export function metricGoalAudioBuffer(
    sample: (seconds: number) => number,
    seconds: number,
    sampleRate = 48_000
): AudioBuffer {
    const length = Math.round(seconds * sampleRate);
    const channels = [new Float32Array(length), new Float32Array(length)];
    for (const channel of channels) {
        for (let frame = 0; frame < length; frame++) {
            channel[frame] = sample(frame / sampleRate);
        }
    }
    return {
        sampleRate,
        length,
        numberOfChannels: channels.length,
        duration: length / sampleRate,
        getChannelData(channel) {
            const data = channels[channel];
            if (data === undefined) {
                throw new RangeError('Unknown audio channel.');
            }
            return data;
        },
        copyFromChannel(destination, channelNumber, bufferOffset = 0) {
            destination.set(
                this.getChannelData(channelNumber).subarray(bufferOffset, bufferOffset + destination.length)
            );
        },
        copyToChannel(source, channelNumber, bufferOffset = 0) {
            this.getChannelData(channelNumber).set(source.subarray(0, length - bufferOffset), bufferOffset);
        },
    };
}

/** A scripted provider's semantic plan; no metric result or private source identity is supplied here. */
export function metricGoalProviderPlan(objective: string, targetIds: readonly string[]) {
    return {
        semantic: { classification: 'complex', uncertainty: [] },
        objective,
        constraints: ['Require actual objective proof before approval.'],
        scope: { targetIds: [...targetIds], targetRanges: [], protectedTargetIds: [], protectedRanges: [] },
        capabilityIds: [],
        assetIds: [],
        alternatives: [],
        validationStrategy: ['Check the actual named-range measurements against the frozen criteria.'],
        stoppingConditions: ['Stop before mutation if actual metric proof is missing or incompatible.'],
    };
}

/** Call only for an explicitly authored whole literal fixture; batch shape never classifies intent. */
export function configuredLiteralMetricState(commandBatch: {
    serialized: string;
    authority: Parameters<typeof parseVersionedCommandBatchEnvelope>[1];
}): string {
    const parsed = parseVersionedCommandBatchEnvelope(commandBatch.serialized, commandBatch.authority);
    if (parsed.status !== 'valid') {
        throw new TypeError(parsed.reason);
    }
    const context = getProjectContext();
    const authority: MetricRequestAuthority = {
        schemaVersion: 1,
        authorityId: 'fixture-literal-authority',
        origin: 'complete-literal-parser',
        callId: null,
        turn: null,
        catalogId: 'fixture-literal-catalog',
        requestDigest: digest(parsed.envelope.intent),
        revision: parsed.envelope.baseRevision,
        projectId: parsed.envelope.projectId,
        selection: getCreativeSelectionSnapshot(context),
        kind: 'literal',
        goals: [],
        creativeAuthority: null,
    };
    return JSON.stringify(
        bindMetricGoalsToBatch({
            commandBatch,
            state: { schemaVersion: 1, authorities: [authority], steps: [], proofs: [], binding: null },
        })
    );
}
