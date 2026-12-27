import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initAudioBufferCacheAccess } from '#/app/initAudioBufferCacheAccess';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { type Clip, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, readUndoHistoryAudioBufferIds } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { cacheAudioBuffer, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { arrangementStore, defaultArrangementId } from '#/modules/Project/stores';
import { collectTrackStateAudioBufferIds, getProjectHandlers } from '#/modules/Project/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { fillCommandRegisteredPorts } from './fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from './fillCrdtDocumentRegisteredPorts';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

const SAMPLE_RATE = 48_000;
const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

let stopProjectionBridge: () => void = () => undefined;

function makeBuffer(samples: Float32Array<ArrayBuffer>): AudioBuffer {
    return {
        length: samples.length,
        sampleRate: SAMPLE_RATE,
        numberOfChannels: 1,
        duration: samples.length / SAMPLE_RATE,
        getChannelData: () => samples,
        copyFromChannel: (dest, _ch, off = 0) => dest.set(samples.subarray(off, off + dest.length)),
        copyToChannel: (src, _ch, off = 0) => samples.set(src, off),
    };
}

function makeTrack(clips: Clip[], overrides: Partial<Track> = {}): Track {
    return {
        id: 'track-1',
        name: 'Vocal',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#2288cc',
        clips,
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...overrides,
    };
}

function makeClip(overrides: Partial<Clip> & { id: string }): Clip {
    return {
        trackId: 'track-1',
        name: overrides.id,
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId: 'orig-buf',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#2288cc',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function readClip(clipId: string): Clip | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

describe('clip denoise and A/B integration', () => {
    beforeEach(async () => {
        vi.stubGlobal('AudioBuffer', function ({ numberOfChannels = 1, length, sampleRate }: AudioBufferOptions) {
            const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
            return {
                duration: length / sampleRate,
                length,
                sampleRate,
                numberOfChannels,
                getChannelData: (ch: number) => channels[ch]!,
                copyFromChannel: (dest: Float32Array, ch: number, off = 0) =>
                    dest.set(channels[ch]!.subarray(off, off + dest.length)),
                copyToChannel: (src: Float32Array, ch: number, off = 0) => channels[ch]!.set(src, off),
            };
        });
        Container.clear();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: { request: (_n: string, _o: LockOptions, task: () => unknown) => Promise.resolve(task()) },
        });
        sessionStorage.clear();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        resetCrdtProjectAuthority('clip-denoise-test');
        fillCrdtDocumentRegisteredPorts();
        fillCommandRegisteredPorts();
        setNotificationEventBus(createEventBus<NotificationEvents>());
        configureAutomergeStoragePort(null);
        registerProjectSlotProjections();
        initAudioBufferCacheAccess();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        registerProductionCommandHandlers([
            getArrangementHandlers(),
            getAutomationHandlers(),
            getAudioRenderingHandlers(),
            getChordTrackHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getMidiGrooveHandlers(),
            getMidiNoteTransformHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ]);
        createCrdtDoc('root');
        projectCrdtToStores();
        stopProjectionBridge = setupProjectionBridge();
        audioBufferCache.clear();
        arrangementStore.set({
            arrangements: [
                {
                    id: defaultArrangementId,
                    name: 'Arrangement 1',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: defaultArrangementId,
        });

        // Deterministic noisy-tail source where higher strength attenuates more strongly.
        const samples = new Float32Array(4800);
        for (let i = 0; i < samples.length; i++) {
            samples[i] = i % 2 === 0 ? 0.01 : -0.01;
        }
        cacheAudioBuffer({ buffer: makeBuffer(samples), bufferId: 'orig-buf' });
    });

    afterEach(() => {
        stopProjectionBridge();
        removeCrdtDoc('root');
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        resetCrdtProjectAuthority('clip-denoise-test');
        audioBufferCache.clear();
        Container.clear();
        sessionStorage.clear();
    });

    it('supports denoise, A/B switch, re-denoise from original, and full CRDT undo/redo', async () => {
        trackStore.set({ tracks: [makeTrack([makeClip({ id: 'clip-1' })])], selectedTrackId: 'track-1' });

        await handleAiDenoiseClip('clip-1', 0.25);
        const afterFirst = readClip('clip-1')!;
        const firstDenoisedId = afterFirst.denoisedAudioBufferId!;
        expect(firstDenoisedId).toMatch(/^orig-buf-denoised-/);
        expect(afterFirst.audioBufferId).toBe(firstDenoisedId);
        expect(afterFirst.originalAudioBufferId).toBe('orig-buf');

        // A/B back to original
        await executeAppAction({
            type: 'setClipDenoiseAudio',
            payload: {
                clipId: 'clip-1',
                audioBufferId: 'orig-buf',
                originalAudioBufferId: 'orig-buf',
                denoisedAudioBufferId: firstDenoisedId,
            },
        });
        expect(readClip('clip-1')!.audioBufferId).toBe('orig-buf');

        // Re-denoise at higher strength — must compute from orig-buf, not firstDenoisedId
        await handleAiDenoiseClip('clip-1', 0.9);
        const afterSecond = readClip('clip-1')!;
        const secondDenoisedId = afterSecond.denoisedAudioBufferId!;
        expect(secondDenoisedId).toMatch(/^orig-buf-denoised-/);
        expect(secondDenoisedId).not.toBe(firstDenoisedId);
        expect(afterSecond.audioBufferId).toBe(secondDenoisedId);

        const firstTail = Math.abs(getCachedAudioBuffer({ bufferId: firstDenoisedId })!.getChannelData(0)[4799]!);
        const secondTail = Math.abs(getCachedAudioBuffer({ bufferId: secondDenoisedId })!.getChannelData(0)[4799]!);
        const expectedAt09 = 0.01 * (1 / Math.sqrt(1 + 0.9 * 3)) ** (0.9 * 5);
        // Stronger single pass from original matches theoretical 0.9 gain (not compounded with 0.25).
        expect(secondTail).toBeLessThan(firstTail);
        expect(Math.abs(secondTail - expectedAt09)).toBeLessThan(0.05 * expectedAt09);

        // Track state & undo history both retain all referenced audioBufferIds
        expect(new Set(collectTrackStateAudioBufferIds(trackStore.value))).toEqual(
            new Set(['orig-buf', secondDenoisedId])
        );
        expect(readUndoHistoryAudioBufferIds()).toContain(firstDenoisedId);
        expect(readUndoHistoryAudioBufferIds()).toContain(secondDenoisedId);

        // Session mirror preserves all three entries across serialization (no explicit undefined keys).
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        const rawMirror = sessionStorage.getItem('sourdaw-undo-session');
        expect(rawMirror).not.toBeNull();
        const parsedMirror: unknown = JSON.parse(rawMirror ?? '{}');
        let past: unknown[] = [];
        if (
            parsedMirror !== null &&
            typeof parsedMirror === 'object' &&
            'past' in parsedMirror &&
            Array.isArray(parsedMirror.past)
        ) {
            past = parsedMirror.past;
        }
        expect(
            past.map((entry: unknown) => {
                if (entry === null || typeof entry !== 'object' || !('action' in entry)) {
                    return undefined;
                }
                const action = entry.action;
                if (action !== null && typeof action === 'object' && 'type' in action) {
                    return action.type;
                }
                return undefined;
            })
        ).toEqual(['setClipDenoiseAudio', 'setClipDenoiseAudio', 'setClipDenoiseAudio']);

        // Undo re-denoise -> back to A (original) with firstDenoisedId preserved
        await undo();
        expect(readClip('clip-1')).toMatchObject({
            audioBufferId: 'orig-buf',
            originalAudioBufferId: 'orig-buf',
            denoisedAudioBufferId: firstDenoisedId,
        });

        // Undo A/B switch -> back to firstDenoisedId
        await undo();
        expect(readClip('clip-1')).toMatchObject({
            audioBufferId: firstDenoisedId,
            originalAudioBufferId: 'orig-buf',
            denoisedAudioBufferId: firstDenoisedId,
        });

        // Undo initial denoise -> back to clean un-denoised clip
        await undo();
        expect(readClip('clip-1')!.audioBufferId).toBe('orig-buf');
        expect(readClip('clip-1')!.originalAudioBufferId).toBeUndefined();
        expect(readClip('clip-1')!.denoisedAudioBufferId).toBeUndefined();

        // Redo all three steps
        await redo();
        expect(readClip('clip-1')!.audioBufferId).toBe(firstDenoisedId);
        await redo();
        expect(readClip('clip-1')!.audioBufferId).toBe('orig-buf');
        await redo();
        expect(readClip('clip-1')!.audioBufferId).toBe(secondDenoisedId);
    });

    it('isolates duplicated clips sharing the same original audio buffer', async () => {
        trackStore.set({
            tracks: [makeTrack([makeClip({ id: 'clip-a' }), makeClip({ id: 'clip-b', startBeat: 4, endBeat: 8 })])],
            selectedTrackId: 'track-1',
        });

        await handleAiDenoiseClip('clip-a', 0.7);
        const clipA = readClip('clip-a')!;
        const clipB = readClip('clip-b')!;
        expect(clipA.audioBufferId).toMatch(/^orig-buf-denoised-/);
        expect(clipB.audioBufferId).toBe('orig-buf');
        expect(clipB.originalAudioBufferId).toBeUndefined();
        expect(clipB.denoisedAudioBufferId).toBeUndefined();
    });

    it('refuses locked clips and frozen tracks without mutating state', async () => {
        trackStore.set({
            tracks: [
                makeTrack([makeClip({ id: 'clip-locked', locked: true })]),
                makeTrack([makeClip({ id: 'clip-frozen', trackId: 'track-2' })], {
                    id: 'track-2',
                    name: 'Frozen',
                    frozen: true,
                }),
            ],
            selectedTrackId: 'track-1',
        });

        await expect(handleAiDenoiseClip('clip-locked', 0.7)).rejects.toThrow(/locked/);
        expect(readClip('clip-locked')!.audioBufferId).toBe('orig-buf');
        await expect(
            executeAppAction({
                type: 'setClipDenoiseAudio',
                payload: {
                    clipId: 'clip-locked',
                    audioBufferId: 'other-buf',
                    originalAudioBufferId: 'orig-buf',
                    denoisedAudioBufferId: 'other-buf',
                },
            })
        ).rejects.toThrow();

        await expect(handleAiDenoiseClip('clip-frozen', 0.7)).rejects.toThrow(/frozen/);
        expect(readClip('clip-frozen')!.audioBufferId).toBe('orig-buf');
        await expect(
            executeAppAction({
                type: 'setClipDenoiseAudio',
                payload: {
                    clipId: 'clip-frozen',
                    audioBufferId: 'other-buf',
                    originalAudioBufferId: 'orig-buf',
                    denoisedAudioBufferId: 'other-buf',
                },
            })
        ).rejects.toThrow();
    });
});
