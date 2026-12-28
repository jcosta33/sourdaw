import { type Mock, afterEach, beforeEach, expect, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { type renderTrackSubgraphOffline } from '#/modules/AudioEngine/useCases';

import { generateToolPlanningOutcome } from '../llmOrchestration/inference';

import { configureMetricGoalProject, metricGoalAudioBuffer, resetMetricGoalProject } from './metricGoalWorkflowFixture';

registerDeviceEnginePorts();

// A committed mute builds a live strip on this context, which jsdom leaves without a stereo panner.
vi.hoisted(() => {
    const OriginalAudioContext = globalThis.AudioContext;
    const createAudioParam = (value: number) => ({
        value,
        setValueAtTime: () => undefined,
        linearRampToValueAtTime: () => undefined,
        exponentialRampToValueAtTime: () => undefined,
        setTargetAtTime: () => undefined,
        cancelScheduledValues: () => undefined,
    });
    function AudioContextWithStereoPanner(options?: AudioContextOptions): AudioContext {
        return Object.assign(new OriginalAudioContext(options), {
            currentTime: 0,
            createStereoPanner: () => ({
                connect: (destination: unknown) => destination,
                disconnect: () => undefined,
                pan: createAudioParam(0),
            }),
        });
    }
    Object.defineProperty(globalThis, 'AudioContext', {
        configurable: true,
        writable: true,
        value: AudioContextWithStereoPanner,
    });
});

export type ComparativeAudioMock = {
    renderTrackSubgraphOffline: Mock;
    renderOffline: Mock;
    renderOfflineInput: Mock;
    updateDeviceParam: Mock;
};

let currentAudio: ComparativeAudioMock | null = null;

export function comparativeAudio(): ComparativeAudioMock {
    if (currentAudio === null) {
        throw new Error('Comparative fixture audio was not registered for this spec file.');
    }
    return currentAudio;
}

export function registerComparativeRequestsHooks(audio: ComparativeAudioMock): void {
    currentAudio = audio;
    beforeEach(() => {
        configureMetricGoalProject({
            label: 'metric comparison test',
            tracks: [
                createTrack({ id: 'master', name: 'Master', kind: 'master' }),
                {
                    ...createTrack({ id: 'drums', name: 'Drums', kind: 'audio' }),
                    devices: [
                        {
                            id: 'drums-trim',
                            name: 'Drums Trim',
                            type: 'builtin-gain',
                            bypassed: false,
                            parameterValues: { 'gain-level': 0 },
                        },
                    ],
                },
                {
                    ...createTrack({ id: 'bass', name: 'Bass', kind: 'audio' }),
                    gain: 0.4,
                    devices: [
                        {
                            id: 'bass-trim',
                            name: 'Bass Trim',
                            type: 'builtin-gain',
                            bypassed: false,
                            parameterValues: { 'gain-level': 0 },
                        },
                    ],
                },
            ],
            sections: [
                { id: 'private-comparison-section', name: 'Chorus', startBeat: 0, endBeat: 4, color: '#ffffff' },
            ],
        });
        expect(trackStore.value?.tracks.find((track) => track.id === 'drums')?.gain).toBe(0.8);
        expect(trackStore.value?.tracks.find((track) => track.id === 'bass')?.gain).toBe(0.4);
        vi.mocked(generateToolPlanningOutcome).mockReset();
        audio.updateDeviceParam.mockReset();
        audio.renderTrackSubgraphOffline.mockReset();
        audio.renderOffline.mockReset().mockImplementation(async () => {
            throw new Error('Named track comparison must not render the master.');
        });
        audio.renderOfflineInput.mockReset().mockImplementation(async () => {
            throw new Error('Named track comparison must not substitute source audio.');
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        resetMetricGoalProject();
    });
}

export const PROMPT = 'Match Drums loudness to Bass over Chorus';
export const RUN_ID = 'metric-comparison-run';
export const SECTION_ID = 'private-comparison-section';

export function sine(amplitude: number, seconds: number): AudioBuffer {
    return metricGoalAudioBuffer((time) => amplitude * Math.sin(2 * Math.PI * 1000 * time), seconds);
}

export type RenderInput = Parameters<typeof renderTrackSubgraphOffline>[0];
