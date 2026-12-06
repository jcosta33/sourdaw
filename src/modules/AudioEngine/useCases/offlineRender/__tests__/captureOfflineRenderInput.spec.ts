import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTrack } from '#/modules/Arrangement/useCases';
import {
    DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
    grinderNeuralLibraryStore,
    readGrinderNeuralModelContent,
} from '#/modules/Grinder/stores';
import { projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { setAudioDeviceRuntimeSink } from '../../../engine/audioDeviceRuntimeSink';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { neuralModelContent } from '../../livePlayback/neuralModelContent';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { type OfflineRenderProjectSource, type OfflineRenderRuntimeSource } from '../OfflineRenderSource';

function makeProjectWithImportedGrinder(): OfflineRenderProjectSource {
    const track = {
        ...createTrack({ id: 'guitar-1', name: 'Guitar', kind: 'audio' }),
        devices: [
            {
                id: 'grinder-1',
                name: 'Grinder',
                type: 'grinder',
                bypassed: false,
                parameterValues: {
                    neuralEnabled: 1,
                    engineMode: 1,
                    neuralModelMode: 1,
                    neuralCustomModelDigest0: 0xdeadbeef,
                },
            },
        ],
    };
    return {
        tracks: { tracks: [track], selectedTrackId: null, ghostClips: [] },
        midi: null,
        transport: null,
        tempoMap: null,
        timeSignatureMap: null,
        automationLanes: [],
        takeLanes: null,
        gainEnvelopes: {},
        sidechainRoutes: [],
        vcaGroups: [],
        grooveTemplates: null,
        chordTrack: null,
        yeastProcessorsByDevice: {},
    };
}

function makeEmptyRuntime(): OfflineRenderRuntimeSource {
    return {
        buffers: { get: () => undefined },
        deviceLatencyMs: new Map(),
        loadedExternalInstanceIds: new Set(),
        externalPluginParameters: null,
        calibrationByDevice: new Map(),
        soloMode: 'sip',
    };
}

describe('captureOfflineRenderInput', () => {
    beforeEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
        neuralModelContent.configure({ modelContent: readGrinderNeuralModelContent });
    });

    afterEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
    });

    it('does not throw on cold boot for a Grinder carrying NAM digest words, omits nativeDevices, and populates instruments', () => {
        const capturedInstrument = vi.fn(async () => {});
        const captureOfflineInstrument = vi.fn(() => capturedInstrument);
        setAudioDeviceRuntimeSink({ captureOfflineInstrument });

        const captured = captureOfflineRenderInput(
            { durationBeats: 4, sampleRate: 48_000 },
            { project: makeProjectWithImportedGrinder(), runtime: makeEmptyRuntime() }
        );

        expect(captureOfflineInstrument).toHaveBeenCalledTimes(1);
        expect(captured.instruments.get('grinder-1')).toBe(capturedInstrument);
        expect(captured.nativeDevices.has('grinder-1')).toBe(false);
    });
});
