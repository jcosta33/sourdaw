import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expect, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { TakeLanesView } from '#/modules/Arrangement/presentations/views';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { createAudioEngine, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import { setAutomationRecordingDependencies } from '#/modules/Automation/useCases';
import { clearUndoHistory, reconcileSessionUndoForProject } from '#/modules/Command/useCases';
import { captureDurableDocumentWitness, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { MixerPanel } from '#/modules/MixerConsole/presentations/views';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { stopPlayback, togglePlayback } from '#/modules/Transport/useCases';
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { configureOfflineRenderProjections } from '../configureOfflineRenderProjections';
import { registerDeviceEnginePorts } from '../registerDeviceEnginePorts';

import { bootWalkProjectWithAudioEngine, readWalkProjectId, teardownWalkProject } from './editUndoWalkBoot';

let cursorBeat = 2;
let startedWorkers = 0;

class SchedulerWorker extends EventTarget {
    onmessage: ((event: MessageEvent) => void) | null = null;
    postMessage(message: unknown): void {
        if (typeof message === 'object' && message !== null && 'type' in message && message.type === 'start') {
            startedWorkers += 1;
        }
    }
    terminate(): void {}
}

export function gainLane() {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === 'gain-ride');
    if (!lane) {
        throw new Error('Expected the captured gain lane.');
    }
    return lane;
}

export function rawGainLane() {
    const lane = getCrdtDoc<{ automation: AutomationStoreState }>('root')?.automation.lanes.find(
        (candidate) => candidate.id === 'gain-ride'
    );
    if (!lane) {
        throw new Error('Expected the raw captured gain lane.');
    }
    return lane;
}

export function resetHistory(): void {
    clearUndoHistory();
    reconcileSessionUndoForProject({ projectId: readWalkProjectId(), captureWitness: captureDurableDocumentWitness });
}

export async function playAt(beat: number): Promise<void> {
    cursorBeat = beat;
    transportStore.set({ ...transportStore.value!, isPlaying: false, playheadPosition: beat });
    const before = startedWorkers;
    const beforeNotices = vi.mocked(notifyUser).mock.calls.length;
    const playbackErrors = vi.spyOn(logger, 'error');

    try {
        await act(async () => {
            togglePlayback();
            await vi.waitUntil(
                () =>
                    startedWorkers === before + 1 ||
                    playbackErrors.mock.calls.length > 0 ||
                    vi.mocked(notifyUser).mock.calls.length > beforeNotices
            );
        });

        const failure = playbackErrors.mock.calls[0]?.[0];
        if (failure) {
            throw new Error('Gain fixture playback failed before scheduler readiness.', { cause: failure });
        }
        const refusal = vi.mocked(notifyUser).mock.calls[beforeNotices];
        if (refusal) {
            throw new Error(`Gain fixture playback was refused: ${refusal[0]}`);
        }

        expect(startedWorkers).toBe(before + 1);
        expect(transportStore.value?.isPlaying).toBe(true);
    } finally {
        playbackErrors.mockRestore();
    }
}

export async function recordFader(
    gain: number,
    samples: Array<[number, number]> = [[2, gain]],
    beforeStop?: () => void | Promise<void>,
    beforeSample?: (index: number) => void | Promise<void>
): Promise<void> {
    await playAt(2);
    const fader = screen.getByRole('slider', { name: 'Gain Comp gain' });
    const cap = fader.querySelector('[data-role="fader-cap"]');
    if (!cap) {
        throw new Error('Expected the real fader cap.');
    }
    const current = trackStore.value!.tracks.find((track) => track.id === 'track')!.gain;
    const startPosition = faderValueToPosition(current, 0, FADER_MAX_GAIN, 'gain');
    await act(async () => {
        fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
        for (const [index, [beat, sample]] of samples.entries()) {
            const preparation = beforeSample?.(index);
            if (preparation) {
                await preparation;
            }
            cursorBeat = beat;
            const targetPosition = faderValueToPosition(sample, 0, FADER_MAX_GAIN, 'gain');
            fireEvent.pointerMove(fader, { pointerId: 1, clientY: 50 + (startPosition - targetPosition) * 100 });
        }
        fireEvent.pointerUp(fader, { button: 0, pointerId: 1 });
    });
    await vi.waitFor(() =>
        expect(trackStore.value!.tracks.find((track) => track.id === 'track')!.gain).toBeCloseTo(gain)
    );
    cursorBeat = 8;
    await beforeStop?.();
    await act(async () => {
        await stopPlayback();
    });
    flushAutomergeStorageWrites();
}

export async function swipeFirstPass(): Promise<void> {
    const button = screen.getByRole('button', { name: 'Comp Gain pass 1 across its full pass' });
    const row = button.parentElement;
    const strip = row?.querySelector('[role="presentation"]');
    if (!strip) {
        throw new Error('Expected the inherited comp swipe strip.');
    }
    await act(async () => {
        fireEvent.pointerDown(strip, { pointerId: 2, isPrimary: true, button: 0, buttons: 1, clientX: 200 / 3 });
        fireEvent.pointerMove(strip, { pointerId: 2, buttons: 1, clientX: 400 / 3 });
        fireEvent.pointerUp(strip, { pointerId: 2, button: 0, clientX: 400 / 3 });
    });
    await vi.waitFor(() => expect(gainLane().writePassComp?.selection).toHaveLength(3));
}

export function setCursorBeat(beat: number): void {
    cursorBeat = beat;
}

export function setupGainWritePassFixture(): void {
    vi.clearAllMocks();
    bootWalkProjectWithAudioEngine(() => {
        registerDeviceEnginePorts();
        return createAudioEngine();
    });
    configureOfflineRenderProjections();
    vi.stubGlobal('Worker', SchedulerWorker);
    startedWorkers = 0;
    cursorBeat = 2;
    const engine = readAudioEngine();
    Object.defineProperties(engine.context, {
        currentTime: { configurable: true, value: 0 },
        baseLatency: { configurable: true, value: 0 },
        outputLatency: { configurable: true, value: 0 },
    });
    setAutomationRecordingDependencies({ getAudioContext: () => engine.context, getCompensationDelay: () => 0 });
    setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => cursorBeat });
    const track = createTrack({ id: 'track', name: 'Gain Comp', kind: 'audio', withoutDefaultDevice: true });
    trackStore.set({
        ...trackStore.value!,
        tracks: [
            ...trackStore.value!.tracks,
            { ...track, gain: 0.8, automationMode: 'write', showVariationLanes: true },
        ],
        selectedTrackId: track.id,
    });
    automationStore.set({
        lanes: [
            {
                id: 'gain-ride',
                trackId: track.id,
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [0, 12].map((beat) => ({ beat, value: 0.2, curve: 'linear', tension: 0 })),
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: FADER_MAX_GAIN,
            },
        ],
    });
    transportStore.set({ ...defaultTransportState, tempo: 120, playheadPosition: 2 });
    flushAutomergeStorageWrites();
    resetHistory();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.dataset.role === 'fader-track') {
            return new DOMRect(0, 0, 40, 100);
        }
        return new DOMRect(0, 0, 200, 24);
    });
    render(
        <TooltipProvider>
            <MixerPanel />
            <TakeLanesView />
        </TooltipProvider>
    );
}

export async function teardownGainWritePassFixture(): Promise<void> {
    await stopPlayback();
    cleanup();
    teardownWalkProject();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
}
