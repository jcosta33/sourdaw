import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { configureProjectCommittedLoopSlots } from '#/app/configureProjectCommittedLoopSlots';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Clip, type Track, defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, replaceClipAudioBuffer } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { AudioEngineToken, getCachedAudioBuffer, registerAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultKneadState, kneadStore, type PitchContour } from '#/modules/Knead/stores';
import {
    type ArrangementStoreState,
    arrangementStore,
    defaultArrangementId,
    defaultProjectStoreState,
    projectStore,
} from '#/modules/Project/stores';
import {
    runProjectLoadTransaction,
    setProjectIdentityTransitionDependencies,
    verifyAudioBufferReferences,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { WaveformEditor } from '../WaveformEditor';

const decodeAudioDataMock = vi.fn<(data: ArrayBuffer) => Promise<AudioBuffer>>();

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => null,
    getCachedAudioBufferWaveformPeaks: vi.fn(() => new Float32Array([0.35, 0.15])),
    isDesktopRuntime: vi.fn(() => false),
    prepareCachedAudioBuffersFromIdb: async () => ({ publish: () => undefined, cancel: () => undefined }),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    stopPlayback: async () => undefined,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('#/modules/Project/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Project/useCases')>();
    return {
        ...actual,
        verifyAudioBufferReferences: vi.fn(actual.verifyAudioBufferReferences),
    };
});

vi.mock('#/components/ui/button', () => ({
    Button: ({
        children,
        variant,
        size,
        asChild: _asChild,
        ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) => (
        <button type="button" data-variant={variant} data-size={size} {...props}>
            {children}
        </button>
    ),
}));

vi.mock('#/components/ui/slider', () => ({
    Slider: ({
        value,
        onValueChange,
        min,
        max,
        step,
        className,
        'aria-label': ariaLabel,
    }: {
        value: number[];
        onValueChange: (v: number[]) => void;
        min?: number;
        max?: number;
        step?: number;
        className?: string;
        'aria-label'?: string;
    }) => (
        <input
            type="range"
            value={value[0]}
            min={min}
            max={max}
            step={step}
            className={className}
            aria-label={ariaLabel}
            onChange={(event) => onValueChange([Number(event.target.value)])}
        />
    ),
}));

vi.mock('#/components/ui/disabled-feature-wrapper', () => ({
    DisabledFeatureWrapper: ({
        children,
        disabled,
        reason,
    }: {
        children: (disabled: boolean) => React.ReactNode;
        disabled: boolean;
        reason: string;
    }) => (
        <div data-disabled={disabled} data-reason={reason}>
            {children(false)}
        </div>
    ),
}));

vi.mock('#/components/daw/DawControlStrip', () => ({
    DawControlStrip: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('#/utils/UI/resolveToken', () => ({
    resolveToken: vi.fn(() => '#151515'),
}));

type ArrangementSnapshot = ArrangementStoreState['arrangements'][number];

type Root = {
    tracks: { tracks: Track[] };
    arrangements: { arrangements: ArrangementSnapshot[] };
};

const contourFixture = (hz: number): PitchContour => ({
    points: [{ time_ms: 0, frequency_hz: hz, confidence: 0.9, voiced: true }],
    sample_rate: 48_000,
    hop_size: 256,
});

function makePcmBuffer(sampleValue: number, length = 8): AudioBuffer {
    const buffer = MockAudioBuffer.create(1, length, 48_000);
    const channel = buffer.getChannelData(0);
    channel.fill(sampleValue);
    return buffer;
}

function makeAudioClip(id: string, trackId: string, audioBufferId: string): Clip {
    return {
        id,
        trackId,
        name: `${id}.wav`,
        type: 'audio',
        audioBufferId,
        startBeat: 0,
        endBeat: 4,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
    };
}

function makeAudioTrack(id: string, clips: Clip[], overrides?: Partial<Track>): Track {
    return {
        ...createTrack({ id, name: id, kind: 'audio', withoutDefaultDevice: true }),
        clips,
        ...overrides,
    };
}

function makeArrangementSnapshot(id: string, tracks: Track[]): ArrangementSnapshot {
    return {
        id,
        name: id,
        tracks: { tracks, selectedTrackId: null },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
    };
}

function findRawClip(clipId: string): Clip | undefined {
    return getCrdtDoc<Root>('root')
        ?.tracks.tracks.flatMap((owner) => owner.clips)
        .find((item) => item.id === clipId);
}

function findProjectedClip(clipId: string): Clip | undefined {
    return trackStore.value?.tracks.flatMap((owner) => owner.clips).find((item) => item.id === clipId);
}

function getDropZone(): HTMLElement {
    const canvas = screen.getByLabelText('Waveform editor');
    const dropZone = canvas.parentElement;
    if (!dropZone) {
        throw new Error('Expected Waveform editor parent drop zone');
    }
    return dropZone;
}

describe('WaveformEditor audio drop authority integration', () => {
    const trackedBufferIds = new Set<string>();
    const bufferToId = new Map<AudioBuffer, string>();
    let previousAudioEngine: unknown;
    let hadPreviousAudioEngine = false;

    const seedBuffer = (bufferId: string, sampleValue: number, length = 8): AudioBuffer => {
        const buffer = makePcmBuffer(sampleValue, length);
        audioBufferCache.set(bufferId, buffer);
        trackedBufferIds.add(bufferId);
        return buffer;
    };

    const dropFile = (dropZone: HTMLElement, fileName: string): void => {
        fireEvent.drop(dropZone, {
            dataTransfer: { files: [new File(['pcm'], fileName, { type: 'audio/wav' })] },
        });
    };

    const expectHistoryEmpty = (): void => {
        expect(undoStore.value?.past ?? []).toHaveLength(0);
        expect(undoHistoryStore.value?.past ?? []).toHaveLength(0);
    };

    const getWrittenIdFor = (buffer: AudioBuffer): string => {
        const id = bufferToId.get(buffer);
        if (!id) {
            throw new Error('Expected decodeAudioFile to have written decoded buffer to audioBufferCache');
        }
        return id;
    };

    const setTrackState = (tracks: Track[]): void => {
        trackStore.set({ tracks, selectedTrackId: null });
        flushAutomergeStorageWrites();
    };

    beforeEach(async () => {
        configureProjectCommittedLoopSlots();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.clearAllMocks();
        trackedBufferIds.clear();
        bufferToId.clear();

        const realSet = audioBufferCache.set.bind(audioBufferCache);
        vi.spyOn(audioBufferCache, 'set').mockImplementation((id: string, buffer: AudioBuffer) => {
            trackedBufferIds.add(id);
            bufferToId.set(buffer, id);
            return realSet(id, buffer);
        });

        hadPreviousAudioEngine = false;
        previousAudioEngine = undefined;
        try {
            previousAudioEngine = Container.get(AudioEngineToken);
            hadPreviousAudioEngine = true;
        } catch {
            previousAudioEngine = undefined;
            hadPreviousAudioEngine = false;
        }
        decodeAudioDataMock.mockReset();
        registerAudioEngine({
            context: {
                decodeAudioData: decodeAudioDataMock,
            },
        } as unknown as Parameters<typeof registerAudioEngine>[0]);

        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);

        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('waveform drop authority integration test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        agentProjectRepairStateStore.set(null);
        projectStore.set({ ...defaultProjectStoreState, loading: false, createdAt: 100, updatedAt: 100 });
        kneadStore.set({ ...defaultKneadState, contours: {} });
        setTrackState([makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-a')])]);
        arrangementStore.set({
            activeArrangementId: 'arr-a',
            arrangements: [
                makeArrangementSnapshot('arr-a', []),
                makeArrangementSnapshot('arr-b', [
                    makeAudioTrack('track-1', [makeAudioClip('clip-other', 'track-1', 'buf-a')]),
                ]),
            ],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        for (const bufferId of trackedBufferIds) {
            audioBufferCache.remove(bufferId);
        }
        trackedBufferIds.clear();
        bufferToId.clear();
        flushAutomergeStorageWrites();
        clearUndoHistory();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        clearHandlerRegistry();
        kneadStore.set({ ...defaultKneadState, contours: {} });
        trackStore.set(defaultTrackState);
        arrangementStore.set({ activeArrangementId: defaultArrangementId, arrangements: [] });
        projectStore.set(defaultProjectStoreState);
        agentProjectRepairStateStore.set(null);
        if (hadPreviousAudioEngine) {
            registerAudioEngine(previousAudioEngine as Parameters<typeof registerAudioEngine>[0]);
        }
        vi.restoreAllMocks();
    });

    it('refuses a delayed drop after another replacement swaps the clip to buf-b', async () => {
        const bufA = seedBuffer('buf-a', 0.25, 8);
        const bufB = seedBuffer('buf-b', 0.75, 16);
        const bufX = makePcmBuffer(-0.5, 12);
        const contour = contourFixture(330);
        kneadStore.set({ ...defaultKneadState, contours: { 'clip-c': contour } });

        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        const dropZone = getDropZone();
        dropFile(dropZone, 'stale-x.wav');

        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        // While drop X is held, clip-c is replaced with buf-b while buf-a stays cached.
        expect(replaceClipAudioBuffer('clip-c', 'buf-b')).toBe(true);
        flushAutomergeStorageWrites();
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-b');
        expect(getCachedAudioBuffer({ bufferId: 'buf-a' })).toBe(bufA);

        const contourAfterB = kneadStore.value?.contours['clip-c'];
        const trackSetSpy = vi.spyOn(trackStore, 'set');
        const verifySpy = vi.mocked(verifyAudioBufferReferences);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        await waitFor(() => {
            const xId = getWrittenIdFor(bufX);
            expect(audioBufferCache.get(xId)).toBeUndefined();
            expect(getCachedAudioBuffer({ bufferId: xId })).toBeNull();
        });

        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-b');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-b');
        expect(audioBufferCache.get('buf-b')).toBe(bufB);
        expect(getCachedAudioBuffer({ bufferId: 'buf-b' })).toBe(bufB);
        expect(kneadStore.value?.contours['clip-c']).toEqual(contourAfterB);
        expect(trackSetSpy).not.toHaveBeenCalled();
        expect(verifySpy).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        expectHistoryEmpty();
    });

    it('keeps the newer overlapping drop when X2 resolves before X1', async () => {
        seedBuffer('buf-a', 0.1, 8);
        const bufX1 = makePcmBuffer(0.3, 10);
        const bufX2 = makePcmBuffer(0.8, 14);
        const decodeX1 = Promise.withResolvers<AudioBuffer>();
        const decodeX2 = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX1.promise).mockReturnValueOnce(decodeX2.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        const dropZone = getDropZone();
        dropFile(dropZone, 'first.wav');
        dropFile(dropZone, 'second.wav');

        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledTimes(2));

        await act(async () => {
            decodeX2.resolve(bufX2);
            await decodeX2.promise;
        });

        const x2Id = getWrittenIdFor(bufX2);
        await waitFor(() => expect(findRawClip('clip-c')?.audioBufferId).toBe(x2Id));
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe(x2Id);
        expect(audioBufferCache.get(x2Id)).toBe(bufX2);

        await act(async () => {
            decodeX1.resolve(bufX1);
            await decodeX1.promise;
        });

        const x1Id = getWrittenIdFor(bufX1);
        await waitFor(() => expect(audioBufferCache.get(x1Id)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe(x2Id);
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe(x2Id);
        expect(audioBufferCache.get(x2Id)).toBe(bufX2);
        expectHistoryEmpty();
    });

    it('discards the superseded overlapping drop when X1 resolves before X2', async () => {
        seedBuffer('buf-a', 0.1, 8);
        const bufX1 = makePcmBuffer(0.3, 10);
        const bufX2 = makePcmBuffer(0.8, 14);
        const decodeX1 = Promise.withResolvers<AudioBuffer>();
        const decodeX2 = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX1.promise).mockReturnValueOnce(decodeX2.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        const dropZone = getDropZone();
        dropFile(dropZone, 'first.wav');
        dropFile(dropZone, 'second.wav');

        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledTimes(2));

        await act(async () => {
            decodeX1.resolve(bufX1);
            await decodeX1.promise;
        });

        const x1Id = getWrittenIdFor(bufX1);
        await waitFor(() => expect(audioBufferCache.get(x1Id)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');

        await act(async () => {
            decodeX2.resolve(bufX2);
            await decodeX2.promise;
        });

        const x2Id = getWrittenIdFor(bufX2);
        await waitFor(() => expect(findRawClip('clip-c')?.audioBufferId).toBe(x2Id));
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe(x2Id);
        expect(audioBufferCache.get(x2Id)).toBe(bufX2);
        expectHistoryEmpty();
    });

    it('refuses a delayed drop when clip-c is removed during decode', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'removed.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        setTrackState([makeAudioTrack('track-1', [])]);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')).toBeUndefined();
        expectHistoryEmpty();
    });

    it('refuses a delayed drop when clip-c moves to track-2 with the same clipId and buf-a', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'moved.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        setTrackState([
            makeAudioTrack('track-1', []),
            makeAudioTrack('track-2', [makeAudioClip('clip-c', 'track-2', 'buf-a')]),
        ]);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.trackId).toBe('track-2');
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expectHistoryEmpty();
    });

    it('refuses a delayed drop when the track activeAlternativeId changes during decode', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        setTrackState([
            makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-a')], {
                activeAlternativeId: 'alt-1',
            }),
        ]);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'alt-changed.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        setTrackState([
            makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-a')], {
                activeAlternativeId: 'alt-2',
            }),
        ]);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expectHistoryEmpty();
    });

    it('refuses a delayed drop when the owning track is frozen during decode', async () => {
        const bufA = seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const contour = contourFixture(440);
        kneadStore.set({ ...defaultKneadState, contours: { 'clip-c': contour } });
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'frozen.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        setTrackState([
            makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-a')], {
                frozen: true,
                freezeState: { status: 'frozen' },
            }),
        ]);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(audioBufferCache.get('buf-a')).toBe(bufA);
        expect(kneadStore.value?.contours['clip-c']).toEqual(contour);
        expectHistoryEmpty();
    });

    it('refuses a delayed drop when the owning clip is locked during decode', async () => {
        const bufA = seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const contour = contourFixture(440);
        kneadStore.set({ ...defaultKneadState, contours: { 'clip-c': contour } });
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'locked.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        setTrackState([makeAudioTrack('track-1', [{ ...makeAudioClip('clip-c', 'track-1', 'buf-a'), locked: true }])]);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(audioBufferCache.get('buf-a')).toBe(bufA);
        expect(kneadStore.value?.contours['clip-c']).toEqual(contour);
        expectHistoryEmpty();
    });

    it('refuses a delayed drop across an arrangement A -> B -> A round trip', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'arr-switch.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        arrangementStore.set({ ...arrangementStore.value!, activeArrangementId: 'arr-b' });
        arrangementStore.set({ ...arrangementStore.value!, activeArrangementId: 'arr-a' });
        flushAutomergeStorageWrites();

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expectHistoryEmpty();
    });

    it('refuses a delayed drop across a project load transition even when clip-c and buf-a match', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'project-switch.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        setTrackState([makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-a')])]);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expectHistoryEmpty();
    });

    it('swaps only clip-c on a healthy drop while isolating sibling clip-sibling and its contour', async () => {
        const bufA = seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(0.9, 12);
        const contourC = contourFixture(220);
        const contourSibling = contourFixture(440);
        kneadStore.set({
            ...defaultKneadState,
            contours: { 'clip-c': contourC, 'clip-sibling': contourSibling },
        });
        setTrackState([
            makeAudioTrack('track-1', [
                makeAudioClip('clip-c', 'track-1', 'buf-a'),
                makeAudioClip('clip-sibling', 'track-1', 'buf-a'),
            ]),
        ]);
        decodeAudioDataMock.mockResolvedValueOnce(bufX);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'healthy-swap.wav');

        await waitFor(() => {
            const xId = getWrittenIdFor(bufX);
            expect(findRawClip('clip-c')?.audioBufferId).toBe(xId);
        });

        const xId = getWrittenIdFor(bufX);
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe(xId);
        expect(findRawClip('clip-sibling')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-sibling')?.audioBufferId).toBe('buf-a');
        expect(audioBufferCache.get('buf-a')).toBe(bufA);
        expect(audioBufferCache.get(xId)).toBe(bufX);
        expect(kneadStore.value?.contours['clip-c']).toBeUndefined();
        expect(kneadStore.value?.contours['clip-sibling']).toEqual(contourSibling);
        expectHistoryEmpty();
    });

    it('refuses a delayed drop when activeAlternativeId changes from undefined to alt-2 during decode', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufX = makePcmBuffer(-0.25, 12);
        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        setTrackState([
            makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-a')], {
                activeAlternativeId: undefined,
            }),
        ]);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'alt-undef-to-2.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        setTrackState([
            makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-a')], {
                activeAlternativeId: 'alt-2',
            }),
        ]);

        const trackSetSpy = vi.spyOn(trackStore, 'set');
        const verifySpy = vi.mocked(verifyAudioBufferReferences);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(trackSetSpy).not.toHaveBeenCalled();
        expect(verifySpy).not.toHaveBeenCalled();
        expectHistoryEmpty();
    });

    it('keeps a healthy drop on the healthy path when buf-a is evicted after clip-c swaps to buf-b', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufB = seedBuffer('buf-b', 0.75, 16);
        const bufX = makePcmBuffer(-0.5, 12);
        setTrackState([
            makeAudioTrack('track-1', [
                makeAudioClip('clip-c', 'track-1', 'buf-a'),
                makeAudioClip('clip-sibling', 'track-1', 'buf-a'),
            ]),
        ]);

        const decodeX = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'evicted-after-swap.wav');
        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledOnce());

        expect(replaceClipAudioBuffer('clip-c', 'buf-b')).toBe(true);
        flushAutomergeStorageWrites();
        audioBufferCache.remove('buf-a');
        expect(getCachedAudioBuffer({ bufferId: 'buf-a' })).toBeNull();

        const trackSetSpy = vi.spyOn(trackStore, 'set');
        const verifySpy = vi.mocked(verifyAudioBufferReferences);

        await act(async () => {
            decodeX.resolve(bufX);
            await decodeX.promise;
        });

        const xId = getWrittenIdFor(bufX);
        await waitFor(() => expect(audioBufferCache.get(xId)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-b');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-b');
        expect(findRawClip('clip-sibling')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-sibling')?.audioBufferId).toBe('buf-a');
        expect(audioBufferCache.get('buf-b')).toBe(bufB);
        expect(trackSetSpy).not.toHaveBeenCalled();
        expect(verifySpy).not.toHaveBeenCalled();
        expectHistoryEmpty();
    });

    it('notifies decode failure on overlapping X2 while still discarding superseded X1', async () => {
        seedBuffer('buf-a', 0.1, 8);
        const bufX1 = makePcmBuffer(0.3, 10);
        const decodeX1 = Promise.withResolvers<AudioBuffer>();
        const decodeX2 = Promise.withResolvers<AudioBuffer>();
        decodeAudioDataMock.mockReturnValueOnce(decodeX1.promise).mockReturnValueOnce(decodeX2.promise);

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        const dropZone = getDropZone();
        dropFile(dropZone, 'first.wav');
        dropFile(dropZone, 'corrupt-second.wav');

        await waitFor(() => expect(decodeAudioDataMock).toHaveBeenCalledTimes(2));

        await act(async () => {
            decodeX2.reject(new Error('decode failed'));
            await expect(decodeX2.promise).rejects.toThrow('decode failed');
        });

        await waitFor(() => {
            expect(notifyUser).toHaveBeenCalledWith(
                'Failed to import "corrupt-second.wav" — unsupported format or corrupt file',
                'error'
            );
        });

        await act(async () => {
            decodeX1.resolve(bufX1);
            await decodeX1.promise;
        });

        const x1Id = getWrittenIdFor(bufX1);
        await waitFor(() => expect(audioBufferCache.get(x1Id)).toBeUndefined());
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-a');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-a');
        expectHistoryEmpty();
    });

    it('skips decoding and cache writes when a healthy drop targets a stale clip source', async () => {
        seedBuffer('buf-a', 0.25, 8);
        const bufB = seedBuffer('buf-b', 0.75, 16);
        setTrackState([makeAudioTrack('track-1', [makeAudioClip('clip-c', 'track-1', 'buf-b')])]);
        const cacheSetSpy = vi.mocked(audioBufferCache.set);
        cacheSetSpy.mockClear();

        render(<WaveformEditor clipId="clip-c" audioBufferId="buf-a" />);
        dropFile(getDropZone(), 'stale-before-decode.wav');
        await act(async () => {
            await Promise.resolve();
        });

        expect(decodeAudioDataMock).not.toHaveBeenCalled();
        expect(cacheSetSpy).not.toHaveBeenCalled();
        expect(findRawClip('clip-c')?.audioBufferId).toBe('buf-b');
        expect(findProjectedClip('clip-c')?.audioBufferId).toBe('buf-b');
        expect(audioBufferCache.get('buf-b')).toBe(bufB);
        expectHistoryEmpty();
    });
});
