import { describe, it, expect, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { LEGACY_MIDI_PROBABILITY_SEED } from '#/modules/MIDI/stores';
import { playheadPositionRef } from '#/modules/Transport/stores';
import { resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { forEachMidiPreviewShape } from '../../models/MidiPreviewGeometry';
import { getRenderedTrackTops, VARIATION_LANE_HEIGHT } from '../../models/TimelineTrackExtent';
import { createTrack } from '../../models/Track';
import { activeRecordingRef } from '../../stores/activeRecordingRef';
import { clipDragPreviewRef } from '../../stores/clipDragPreviewRef';
import { inlineMidiNotePreviewRef } from '../../stores/inlineMidiNotePreviewRef';
import { defaultSoloModeState, soloModeStore } from '../../stores/soloModeStore';
import { defaultTimelineEditingState, timelineEditingStore } from '../../stores/timelineEditingStore';
import { buildTimelineRenderModel } from '../buildTimelineRenderModel';
import { readLiveAudibility } from '../readLiveAudibility';
import { toggleInlineAutomation } from '../timelineEditing/toggleInlineAutomation';
import { hitTestClip } from '../timelineInteractions/hitTestClip/hitTestClip';

import type { MidiStoreState } from '#/modules/MIDI/stores';
import type { Preferences } from '#/modules/Preferences/stores';
import type { TransportState } from '#/modules/Transport/stores';
import type { ClipRenderModel } from '../../models/TimelineRenderModel';
import type { TakeLaneStoreState } from '../../stores/takeLaneStore';
import type { TimelineViewState } from '../../stores/timelineViewStore';
import type { TrackStoreState } from '../../stores/trackStore';

type TrackStoreSubscribe = (typeof import('../../stores/trackStore'))['trackStore']['subscribe'];
type TrackStoreSubscribeReact = (typeof import('../../stores/trackStore'))['trackStore']['subscribeReact'];

const {
    trackStoreMock,
    transportStoreMock,
    tempoMapStoreMock,
    timelineViewStoreMock,
    midiStoreMock,
    clipSelectionStoreMock,
    preferencesStoreMock,
    takeLaneStoreMock,
    warpStateStoreMock,
} = vi.hoisted(() => ({
    trackStoreMock: (() => {
        const subscribers = new Set<Parameters<TrackStoreSubscribe>[0]>();
        const reactSubscribers = new Set<Parameters<TrackStoreSubscribeReact>[0]>();
        const mock = {
            value: null as TrackStoreState | null,
            set: vi.fn((value: TrackStoreState | null) => {
                mock.value = value;
                for (const callback of subscribers) {
                    try {
                        callback(value);
                    } catch {
                        // Listener failures must not prevent later listeners from being notified.
                    }
                }
                for (const listener of reactSubscribers) {
                    try {
                        listener();
                    } catch {
                        // Listener failures must not prevent later listeners from being notified.
                    }
                }
            }),
            subscribe: vi.fn<TrackStoreSubscribe>((callback) => {
                subscribers.add(callback);
                return () => subscribers.delete(callback);
            }),
            subscribeReact: vi.fn<TrackStoreSubscribeReact>((listener) => {
                reactSubscribers.add(listener);
                return () => reactSubscribers.delete(listener);
            }),
            getSnapshot: vi.fn(() => mock.value),
        };
        return mock;
    })(),
    transportStoreMock: { value: null as Partial<TransportState> | null, set: vi.fn() },
    tempoMapStoreMock: {
        value: { changes: [] as Array<{ id: string; beat: number; tempo: number; curve: 'instant' }> },
    },
    timelineViewStoreMock: { value: null as Partial<TimelineViewState> | null, set: vi.fn() },
    midiStoreMock: { value: null as MidiStoreState | null, set: vi.fn() },
    clipSelectionStoreMock: {
        value: null as { selectedClipId: string | null; selectedClipIds: string[] } | null,
        set: vi.fn(),
    },
    preferencesStoreMock: { value: null as Partial<Preferences> | null, set: vi.fn() },
    takeLaneStoreMock: { value: null as TakeLaneStoreState | null },
    warpStateStoreMock: (() => {
        const mock: {
            value: {
                states: Record<
                    string,
                    {
                        enabled: boolean;
                        originalTempo: number | null;
                        markers: Array<{ id: string; originalBeat: number; warpedBeat: number }>;
                        stretchMode: string;
                    }
                >;
            } | null;
        } = { value: { states: {} } };
        return mock;
    })(),
}));

vi.mock('../readLiveAudibility', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../readLiveAudibility')>();
    return { readLiveAudibility: vi.fn(actual.readLiveAudibility) };
});
vi.mock('../../stores/trackStore', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, trackStore: trackStoreMock };
});
vi.mock('../../stores/takeLaneStore', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, takeLaneStore: takeLaneStoreMock };
});
vi.mock('../../stores/warpStates', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, warpStateStore: warpStateStoreMock };
});
vi.mock('#/modules/Transport/stores', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        transportStore: transportStoreMock,
        tempoMapStore: tempoMapStoreMock,
        readTempoAtBeat: ({ beat }: { beat: number }) =>
            tempoMapStoreMock.value.changes.findLast((change) => change.beat <= beat)?.tempo ??
            transportStoreMock.value?.tempo ??
            120,
        playheadPositionRef: { current: 0 },
    };
});
vi.mock('../../stores/timelineViewStore', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, timelineViewStore: timelineViewStoreMock };
});
vi.mock('#/modules/MIDI/stores', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, midiStore: midiStoreMock };
});
vi.mock('../../stores/clipSelectionStore', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        clipSelectionStore: clipSelectionStoreMock,
    };
});
vi.mock('#/modules/Preferences/stores', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, preferencesStore: preferencesStoreMock };
});
vi.mock('../../stores/clipDragPreviewRef', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, clipDragPreviewRef: { current: null } };
});
vi.mock('../../stores/inlineMidiNotePreviewRef', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, inlineMidiNotePreviewRef: { current: null } };
});
vi.mock('../../stores/activeRecordingRef', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, activeRecordingRef: { current: [] } };
});

describe('buildTimelineRenderModel', () => {
    it('projects canonical slip preview through its owned comp programme without moving the rectangle', () => {
        const source = clip({
            id: 'slip',
            type: 'audio',
            audioBufferId: 'bursts',
            audioOffsetBeats: 99,
            audioOffsetSeconds: 0.25,
            audioUnwrappedOffsetSeconds: 0.25,
        });
        const snapshot = {
            startBeat: 0,
            audioOffsetSeconds: 1,
            audioLoopStartSeconds: 1,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 0,
            loopOriginBeat: 0,
            loopLength: 4,
        };
        seedStores({
            tracks: [{ ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }), clips: [source] }],
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 't',
                        takes: [
                            { id: 'take', clipId: 'slip', name: 'Manual', startBeat: 0, endBeat: 4, selected: true },
                        ],
                        activeCompRegions: [{ takeId: 'take', startBeat: 0, endBeat: 4, audioSource: snapshot }],
                    },
                ],
            },
        });
        const before = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        const pos = { trackId: 't', startBeat: 0, endBeat: 4, audioSlipOffsetBeats: 0.7 };
        clipDragPreviewRef.current = { positions: new Map([['slip', pos]]), originals: new Map([['slip', pos]]) };
        const preview = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        expect(preview.startBeat).toBe(before.startBeat);
        expect(preview.endBeat).toBe(before.endBeat);
        expect(preview.audioOffsetSeconds).toBeCloseTo(0.35);
        expect(preview.audioProgramme?.[0]?.audioOffsetSeconds).toBeCloseTo(1.1);
        expect(before.audioProgramme?.[0]?.audioOffsetSeconds).toBe(1);
        expect(trackStoreMock.value?.tracks[0]!.clips[0]).toEqual(source);
        clipDragPreviewRef.current = null;
    });

    it('carries canonical audio source fields and the map the waveform will invert', () => {
        const source = clip({
            id: 'audio-source',
            type: 'audio',
            audioOffsetBeats: 12,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: -1,
            audioLoopPassEntrySeconds: 0.5,
            audioLoopPassOriginBeat: 1,
            loopOriginBeat: 2,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        });
        seedStores({ tracks: [{ ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }), clips: [source] }] });
        tempoMapStoreMock.value = {
            changes: [
                { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'slow', beat: 4, tempo: 60, curve: 'instant' },
            ],
        };

        const model = buildTimelineRenderModel();

        expect(model.tracks[0]?.clips[0]).toMatchObject({
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: -1,
            audioLoopPassEntrySeconds: 0.5,
            audioLoopPassOriginBeat: 1,
            loopOriginBeat: 2,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        });
        const timeline = model.sourceTimeline;
        if (!timeline) {
            throw new Error('Expected the captured source timeline');
        }
        expect(timeline.secondsAtBeat(5)).toBe(3);
        expect(timeline.beatAtSeconds(3)).toBe(5);
        // Neither mutating the former store array nor publishing its replacement may move this model.
        tempoMapStoreMock.value.changes[1]!.tempo = 45;
        expect(timeline.secondsAtBeat(5)).toBe(3);
        expect(timeline.beatAtSeconds(3)).toBe(5);
        tempoMapStoreMock.value = {
            changes: [
                { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'slower', beat: 4, tempo: 45, curve: 'instant' },
            ],
        };
        const replacement = buildTimelineRenderModel().sourceTimeline;
        expect(replacement?.secondsAtBeat(5)).toBeCloseTo(10 / 3, 12);
        expect(replacement?.beatAtSeconds(10 / 3)).toBe(5);
        expect(timeline.secondsAtBeat(5)).toBe(3);
    });

    it('keeps the captured flat base tempo when a later model uses a different one', () => {
        seedStores({ transport: { tempo: 120 } });
        const timeline = buildTimelineRenderModel().sourceTimeline;
        if (!timeline) {
            throw new Error('Expected the captured source timeline');
        }
        expect(timeline.secondsAtBeat(4)).toBe(2);
        expect(timeline.beatAtSeconds(2)).toBe(4);

        transportStoreMock.value = { tempo: 60 };

        const replacement = buildTimelineRenderModel().sourceTimeline;
        expect(replacement?.secondsAtBeat(4)).toBe(4);
        expect(replacement?.beatAtSeconds(4)).toBe(4);
        expect(timeline.secondsAtBeat(4)).toBe(2);
        expect(timeline.beatAtSeconds(2)).toBe(4);
    });

    it('keeps the shared track fixture reactive across subscribers, value, and getSnapshot', async () => {
        const { trackStore } = await import('../../stores/trackStore');
        const previous = trackStore.value;
        const subscriber = vi.fn();
        const reactSubscriber = vi.fn();
        const unsubscribe = trackStore.subscribe(subscriber);
        const unsubscribeReact = trackStore.subscribeReact(reactSubscriber);
        const next: TrackStoreState = { tracks: [], selectedTrackId: null, ghostClips: [] };

        try {
            trackStore.set(next);
            expect(subscriber).toHaveBeenCalledOnce();
            expect(subscriber).toHaveBeenCalledWith(next);
            expect(reactSubscriber).toHaveBeenCalledOnce();
            expect(trackStore.getSnapshot()).toBe(next);
            expect(trackStore.value).toBe(next);

            unsubscribe();
            unsubscribeReact();
            trackStore.set(previous);
            expect(subscriber).toHaveBeenCalledOnce();
            expect(reactSubscriber).toHaveBeenCalledOnce();
            expect(trackStore.getSnapshot()).toBe(previous);
            expect(trackStore.value).toBe(previous);
        } finally {
            unsubscribe();
            unsubscribeReact();
            trackStore.set(previous);
        }
    });

    it('isolates reactive track store listener failures and cleans up subscriptions', async () => {
        const { trackStore } = await import('../../stores/trackStore');
        const previous = trackStore.value;
        const failingSubscriber = vi.fn<Parameters<TrackStoreSubscribe>[0]>(() => {
            throw new Error('legacy subscriber failed');
        });
        const laterSubscriber = vi.fn();
        const failingReactSubscriber = vi.fn<Parameters<TrackStoreSubscribeReact>[0]>(() => {
            throw new Error('React subscriber failed');
        });
        const laterReactSubscriber = vi.fn();
        const next: TrackStoreState = { tracks: [], selectedTrackId: null, ghostClips: [] };

        let unsubscribeFailing: (() => void) | undefined;
        let unsubscribeLater: (() => void) | undefined;
        let unsubscribeFailingReact: (() => void) | undefined;
        let unsubscribeLaterReact: (() => void) | undefined;

        try {
            unsubscribeFailing = trackStore.subscribe(failingSubscriber);
            unsubscribeLater = trackStore.subscribe(laterSubscriber);
            unsubscribeFailingReact = trackStore.subscribeReact(failingReactSubscriber);
            unsubscribeLaterReact = trackStore.subscribeReact(laterReactSubscriber);

            expect(() => trackStore.set(next)).not.toThrow();
            expect(failingSubscriber).toHaveBeenCalledOnce();
            expect(laterSubscriber).toHaveBeenCalledOnce();
            expect(failingReactSubscriber).toHaveBeenCalledOnce();
            expect(laterReactSubscriber).toHaveBeenCalledOnce();

            unsubscribeFailing();
            unsubscribeLater();
            unsubscribeFailingReact();
            unsubscribeLaterReact();
            trackStore.set(previous);

            expect(failingSubscriber).toHaveBeenCalledOnce();
            expect(laterSubscriber).toHaveBeenCalledOnce();
            expect(failingReactSubscriber).toHaveBeenCalledOnce();
            expect(laterReactSubscriber).toHaveBeenCalledOnce();
        } finally {
            unsubscribeFailing?.();
            unsubscribeLater?.();
            unsubscribeFailingReact?.();
            unsubscribeLaterReact?.();
            trackStore.set(previous);
        }
    });

    it('returns a model with tracks from the injected track store', () => {
        trackStoreMock.value = {
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'One', kind: 'midi' }),
                    clips: [],
                    devices: [],
                    gain: 1,
                    pan: 0,
                    muted: false,
                    soloed: false,
                    armed: false,
                    disabled: false,
                    height: 48,
                    outputId: 'hw_out',
                    sends: [],
                    parentId: null,
                    color: '#000',
                    automationMode: 'read',
                },
            ],
            selectedTrackId: null,
        };
        transportStoreMock.value = {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
        };
        playheadPositionRef.current = 0;
        timelineViewStoreMock.value = { pixelsPerBeat: 12, scrollX: 0, scrollY: 0 };
        midiStoreMock.value = {
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        clipSelectionStoreMock.value = { selectedClipId: null, selectedClipIds: [] };
        preferencesStoreMock.value = { trackHeight: 'normal' };
        clipDragPreviewRef.current = null;
        activeRecordingRef.current = [];

        Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 800 });

        const model = buildTimelineRenderModel();
        expect(model.tracks).toHaveLength(1);
        expect(model.tracks[0]!.id).toBe('t1');
        expect(model.viewportEndBeat).toBeGreaterThan(0);
    });

    // Regression: the transport store mints a new object every playhead tick
    // during playback. Keying cache invalidation on the whole object rebuilt
    // the entire track/clip tree every frame. Only render-affecting transport
    // fields (tempo) should bust the cache.
    it('does not rebuild the track tree when only playhead-only transport fields change', () => {
        trackStoreMock.value = {
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'One', kind: 'midi' }),
                    clips: [],
                    color: '#000',
                    muted: false,
                    soloed: false,
                    height: 48,
                    parentId: null,
                    automationMode: 'read',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            selectedTrackId: null,
        };
        timelineViewStoreMock.value = { pixelsPerBeat: 12, scrollX: 0, scrollY: 0 };
        midiStoreMock.value = {
            probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        clipSelectionStoreMock.value = { selectedClipId: null, selectedClipIds: [] };
        preferencesStoreMock.value = { trackHeight: 'normal' };
        clipDragPreviewRef.current = null;
        activeRecordingRef.current = [];
        playheadPositionRef.current = 0;

        // First build — tempo 120, playhead 0.
        transportStoreMock.value = { tempo: 120, isPlaying: true, playheadPosition: 0 };
        const first = buildTimelineRenderModel();
        const tracksRef = first.tracks;

        // Simulate a playhead tick: a NEW transport object, same tempo, advanced
        // playhead. The track tree must be reused (same array reference).
        transportStoreMock.value = { tempo: 120, isPlaying: true, playheadPosition: 4 };
        playheadPositionRef.current = 4;
        const second = buildTimelineRenderModel();
        expect(second.tracks).toBe(tracksRef);
        expect(second.playheadPosition).toBe(4);

        // Changing tempo IS render-affecting and must rebuild the tree.
        transportStoreMock.value = { tempo: 140, isPlaying: true, playheadPosition: 4 };
        const third = buildTimelineRenderModel();
        expect(third.tracks).not.toBe(tracksRef);
        expect(third.tempo).toBe(140);
    });
});

// Minimal clip/note factories: fill required Clip/MidiNote fields the render-
// model does not read, so fixtures specify only the fields under test.
type TestClip = TrackStoreState['tracks'][number]['clips'][number];
type TestNote = MidiStoreState['notesByClipId'][string][number];

function clip(overrides: Partial<TestClip> & Pick<TestClip, 'id'>): TestClip {
    return {
        trackId: 't',
        name: 'clip',
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        color: '#000',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        locked: false,
        muted: false,
        ...overrides,
    };
}

function note(overrides: Partial<TestNote>): TestNote {
    return { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100, ...overrides };
}

// Seed all stores to a clean baseline, then apply overrides. Each test gets a
// deterministically fresh renderCache (cleared by changing the track ref).
function seedStores(overrides: {
    tracks?: TrackStoreState['tracks'];
    midiByClip?: Record<string, TestNote[]>;
    selectedClipId?: string | null;
    transport?: Partial<TransportState>;
    view?: Partial<TimelineViewState>;
    ghostClips?: NonNullable<TrackStoreState['ghostClips']>;
    takeLanes?: TakeLaneStoreState;
}): void {
    tempoMapStoreMock.value = { changes: [] };
    takeLaneStoreMock.value = overrides.takeLanes ?? null;
    warpStateStoreMock.value = { states: {} };
    trackStoreMock.value = {
        tracks: overrides.tracks ?? [],
        selectedTrackId: null,
        ghostClips: overrides.ghostClips ?? [],
    };
    transportStoreMock.value = { tempo: 120, isRecording: false, ...overrides.transport };
    timelineViewStoreMock.value = { pixelsPerBeat: 12, scrollX: 0, scrollY: 0, ...overrides.view };
    midiStoreMock.value = {
        probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
        notesByClipId: overrides.midiByClip ?? {},
        ccByClipId: {},
        pitchBendByClipId: {},
    };
    clipSelectionStoreMock.value = {
        selectedClipId: overrides.selectedClipId ?? null,
        selectedClipIds: [],
    };
    preferencesStoreMock.value = { trackHeight: 'normal' };
    clipDragPreviewRef.current = null;
    activeRecordingRef.current = [];
    inlineMidiNotePreviewRef.current = null;
    playheadPositionRef.current = 0;
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 800 });
}

function programmeWindows(model: ReturnType<typeof buildTimelineRenderModel>, clipId: string) {
    const displayed = model.tracks[0]!.clips.find((item) => item.id === clipId);
    if (!displayed) {
        throw new Error('Expected the emitted clip model');
    }
    return displayed.audioProgramme?.map((part) => [part.startBeat, part.endBeat, part.audioOffsetSeconds]);
}

describe('buildTimelineRenderModel — audible audio programme', () => {
    it('shows the selected unplaced take depth across a loop whose region opens inside a pass and a tempo edit', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({
                            id: 'recording',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 8,
                            audioBufferId: 'passes',
                            audioOffsetSeconds: 0,
                            loopEnabled: true,
                            loopLength: 4,
                            stretchMode: 'timestretch',
                            stretchRatio: 2,
                        }),
                    ],
                },
            ],
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 't',
                        takes: [
                            {
                                id: 'second-pass',
                                clipId: 'recording',
                                name: 'Second pass',
                                startBeat: 0,
                                endBeat: 8,
                                selected: true,
                                sourceOffsetBeats: 4,
                                sourceOffsetSeconds: 2,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 1, endBeat: 7, takeId: 'second-pass' }],
                    },
                ],
            },
        });
        tempoMapStoreMock.value = {
            changes: [
                { id: 'base', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'slow', beat: 4, tempo: 60, curve: 'instant' },
            ],
        };

        const model = buildTimelineRenderModel();
        const displayedClip = model.tracks[0]!.clips[0]!;
        expect([displayedClip.startBeat, displayedClip.endBeat]).toEqual([0, 8]);
        expect(displayedClip.audioProgramme?.find((part) => part.startBeat === 1)).toMatchObject({
            startBeat: 1,
            endBeat: 7,
            audioOffsetSeconds: 3,
            loopEnabled: true,
            loopLength: 4,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        });
    });

    it('draws a selected middle phrase and a retained source tile in the base gap', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({
                            id: 'recording',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 8,
                            audioBufferId: 'bursts',
                            audioOffsetSeconds: 0,
                        }),
                    ],
                },
            ],
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 't',
                        takes: [
                            {
                                id: 'middle',
                                clipId: 'recording',
                                name: 'Middle',
                                startBeat: 0,
                                endBeat: 8,
                                selected: true,
                                sourceOffsetSeconds: 1,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'middle' }],
                        baseGapAudioSources: [
                            {
                                clipId: 'recording',
                                startBeat: 4,
                                endBeat: 6,
                                audioSource: {
                                    startBeat: 4,
                                    audioOffsetSeconds: 10,
                                    audioLoopStartSeconds: 10,
                                    audioLoopPassEntrySeconds: 10,
                                    audioLoopPassOriginBeat: 4,
                                    loopOriginBeat: 4,
                                    loopLength: 8,
                                },
                            },
                        ],
                    },
                ],
            },
        });

        const model = buildTimelineRenderModel();
        expect([model.tracks[0]!.clips[0]!.startBeat, model.tracks[0]!.clips[0]!.endBeat]).toEqual([0, 8]);
        expect(programmeWindows(model, 'recording')).toEqual([
            [0, 2, 0],
            [2, 4, 2],
            [4, 6, 10],
            [6, 8, 3],
        ]);
    });

    it('leaves silence outside a placed pass and stops at its exclusive PCM end', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({
                            id: 'recording',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 8,
                            audioBufferId: 'bursts',
                            audioOffsetSeconds: 0,
                        }),
                    ],
                },
            ],
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 't',
                        takes: [
                            {
                                id: 'placed',
                                clipId: 'recording',
                                name: 'Placed',
                                startBeat: 0,
                                endBeat: 8,
                                selected: true,
                                passOriginBeat: 0,
                                passOriginSourceSeconds: 0,
                                passAnchorSeconds: 1,
                                passDepthSeconds: 2,
                                passSourceEndSeconds: 3,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'placed' }],
                    },
                ],
            },
        });

        expect(programmeWindows(buildTimelineRenderModel(), 'recording')).toEqual([[2, 4, 2]]);
    });

    it('preserves negative pre-roll and lets canonical zero override stale beat offsets', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({
                            id: 'preroll',
                            type: 'audio',
                            audioBufferId: 'bursts',
                            startBeat: 0,
                            endBeat: 4,
                            audioOffsetBeats: 99,
                            audioOffsetSeconds: -1,
                        }),
                        clip({
                            id: 'zero',
                            type: 'audio',
                            audioBufferId: 'bursts',
                            startBeat: 5,
                            endBeat: 9,
                            audioOffsetBeats: 99,
                            audioOffsetSeconds: 0,
                        }),
                    ],
                },
            ],
        });

        const model = buildTimelineRenderModel();
        expect(model.tracks[0]!.clips.map((part) => [part.startBeat, part.endBeat, part.audioOffsetSeconds])).toEqual([
            [0, 4, -1],
            [5, 9, 0],
        ]);
        expect(model.tracks[0]!.clips.every((part) => part.audioProgramme === undefined)).toBe(true);
    });

    it('invalidates only a changed comp projection while preserving the earlier model snapshot', () => {
        const source = clip({
            id: 'recording',
            type: 'audio',
            audioBufferId: 'bursts',
            audioOffsetSeconds: 0,
            startBeat: 0,
            endBeat: 4,
        });
        const lane = {
            id: 'lane',
            trackId: 't',
            takes: [
                {
                    id: 'take',
                    clipId: 'recording',
                    name: 'Take',
                    startBeat: 0,
                    endBeat: 4,
                    selected: true,
                    sourceOffsetSeconds: 1,
                },
            ],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take' }],
        };
        seedStores({
            tracks: [{ ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }), clips: [source] }],
            takeLanes: { lanes: [lane] },
        });
        const before = buildTimelineRenderModel();
        const beforeTracks = before.tracks;
        expect(programmeWindows(before, 'recording')).toEqual([[0, 4, 1]]);

        takeLaneStoreMock.value = {
            lanes: [
                {
                    ...lane,
                    takes: [{ ...lane.takes[0]!, sourceOffsetSeconds: 2 }],
                },
            ],
        };
        const after = buildTimelineRenderModel();
        expect(after.tracks).not.toBe(beforeTracks);
        expect(programmeWindows(after, 'recording')).toEqual([[0, 4, 2]]);
        expect(programmeWindows(before, 'recording')).toEqual([[0, 4, 1]]);
    });

    it('keeps the chosen source in step with a clip drag preview without moving its committed rectangle', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({
                            id: 'recording',
                            type: 'audio',
                            startBeat: 0,
                            endBeat: 8,
                            audioBufferId: 'bursts',
                            audioOffsetSeconds: 0,
                        }),
                    ],
                },
            ],
            takeLanes: {
                lanes: [
                    {
                        id: 'lane',
                        trackId: 't',
                        takes: [
                            {
                                id: 'take',
                                clipId: 'recording',
                                name: 'Take',
                                startBeat: 0,
                                endBeat: 8,
                                selected: true,
                                sourceOffsetSeconds: 1,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'take' }],
                    },
                ],
            },
        });
        const committed = buildTimelineRenderModel();
        clipDragPreviewRef.current = {
            positions: new Map([['recording', { trackId: 't', startBeat: 10, endBeat: 18 }]]),
            originals: new Map(),
        };

        const preview = buildTimelineRenderModel();
        expect([preview.tracks[0]!.clips[0]!.startBeat, preview.tracks[0]!.clips[0]!.endBeat]).toEqual([10, 18]);
        expect(preview.tracks[0]!.clips[0]!.audioProgramme?.find((part) => part.startBeat === 12)).toMatchObject({
            startBeat: 12,
            endBeat: 14,
            audioOffsetSeconds: 2,
        });
        expect(committed.tracks[0]!.clips[0]!.audioProgramme?.find((part) => part.startBeat === 2)).toMatchObject({
            startBeat: 2,
            endBeat: 4,
            audioOffsetSeconds: 2,
        });
        expect([committed.tracks[0]!.clips[0]!.startBeat, committed.tracks[0]!.clips[0]!.endBeat]).toEqual([0, 8]);
    });
});

describe('buildTimelineRenderModel — clip arrays the renderers cache by', () => {
    const tracksWith = (clips: TestClip[]) => [{ ...createTrack({ id: 't', name: 'T', kind: 'midi' }), clips }];

    it('hands out a new clip array each time a recording clip grows', () => {
        seedStores({ tracks: tracksWith([clip({ id: 'rec', endBeat: 0 })]), transport: { isRecording: true } });
        activeRecordingRef.current = ['rec'];
        playheadPositionRef.current = 2;
        const first = buildTimelineRenderModel().tracks[0]!.clips;

        playheadPositionRef.current = 3;
        const second = buildTimelineRenderModel().tracks[0]!.clips;

        expect(second).not.toBe(first);
        expect(second[0]!.endBeat).toBe(3);
        expect(buildTimelineRenderModel().tracks[0]!.clips).toBe(second);
        activeRecordingRef.current = [];
    });

    it('keeps the array of a track the drag preview does not touch', () => {
        const other = { ...createTrack({ id: 'o', name: 'O', kind: 'midi' }), clips: [clip({ id: 'still' })] };
        seedStores({ tracks: [...tracksWith([clip({ id: 'dragged' })]), other] });
        const committed = buildTimelineRenderModel().tracks[1]!.clips;
        clipDragPreviewRef.current = {
            positions: new Map([['dragged', { trackId: 't', startBeat: 2, endBeat: 6 }]]),
            originals: new Map(),
        };

        expect(buildTimelineRenderModel().tracks[1]!.clips).toBe(committed);
        clipDragPreviewRef.current = null;
    });
});

describe('buildTimelineRenderModel — drawing order during a drag', () => {
    const seedRow = () => {
        const clips = [
            clip({ id: 'dragged', startBeat: 0, endBeat: 4 }),
            clip({ id: 'still', startBeat: 4, endBeat: 8 }),
            clip({ id: 'last', startBeat: 8, endBeat: 12 }),
        ];
        seedStores({ tracks: [{ ...createTrack({ id: 't', name: 'T', kind: 'midi' }), clips }] });
    };
    const drag = (...ids: string[]) => {
        clipDragPreviewRef.current = {
            positions: new Map(ids.map((id) => [id, { trackId: 't', startBeat: 5, endBeat: 9 }])),
            originals: new Map(),
        };
        const track = buildTimelineRenderModel().tracks[0]!;
        clipDragPreviewRef.current = null;
        return track;
    };
    const idsOf = (clips: readonly { id: string }[] | undefined) => clips?.map((item) => item.id);

    it('draws a moved clip last and leaves the clips of the row in their order', () => {
        seedRow();

        const track = drag('dragged');

        expect(idsOf(track.clips)).toEqual(['dragged', 'still', 'last']);
        expect(idsOf(track.drawnClips)).toEqual(['still', 'last', 'dragged']);
        expect(track.drawnClips![2]).toBe(track.clips[0]);
        expect(track.drawnClips![2]!.startBeat).toBe(5);
    });

    it('gives no drawing order when the moved clips are the whole row', () => {
        seedRow();

        expect(drag('dragged', 'still', 'last').drawnClips).toBeUndefined();
    });
});

describe('buildTimelineRenderModel — clip-start tempo', () => {
    it('projects normal, ghost, and variation clips and invalidates a cached model on a map-only edit', () => {
        const audioClip = clip({ id: 'audio', type: 'audio', startBeat: 4, audioOffsetBeats: 1 });
        const ghost = clip({ id: 'ghost', type: 'audio', startBeat: 4, audioOffsetBeats: 1 });
        const alternative = clip({ id: 'alternative', type: 'audio', startBeat: 4, audioOffsetBeats: 1 });
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [audioClip],
                    alternatives: [{ id: 'alt', name: 'Alt', clips: [alternative] }],
                    showVariationLanes: true,
                },
            ],
            ghostClips: [{ ...ghost, trackId: 't' }],
        });
        const first = buildTimelineRenderModel();
        expect(first.tracks[0]!.clips[0]!.clipStartTempo).toBe(120);

        tempoMapStoreMock.value = { changes: [{ id: 'slow', beat: 4, tempo: 90, curve: 'instant' }] };
        const second = buildTimelineRenderModel();
        expect(second.tracks).not.toBe(first.tracks);
        expect(second.tracks[0]!.clips.map((item) => item.clipStartTempo)).toEqual([90, 90]);
        expect(second.tracks[0]!.variationLanes![0]!.clips[0]!.clipStartTempo).toBe(90);

        clipDragPreviewRef.current = {
            positions: new Map([['audio', { trackId: 't', startBeat: 2, endBeat: 6 }]]),
            originals: new Map(),
        };
        const preview = buildTimelineRenderModel();
        expect(preview.tracks[0]!.clips[0]!.clipStartTempo).toBe(120);
    });
});

describe('buildTimelineRenderModel — track visibility', () => {
    it('hides master tracks from the rendered list', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 'm', name: 'Master', kind: 'master' }),
                    clips: [],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
                {
                    ...createTrack({ id: 't', name: 'Track', kind: 'midi' }),
                    clips: [],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        expect(buildTimelineRenderModel().tracks.map((t) => t.id)).toEqual(['t']);
    });

    it('hides children of a collapsed folder but shows top-level tracks', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 'folder', name: 'Folder', kind: 'folder' }),
                    clips: [],
                    color: '#000',
                    collapsed: true,
                    alternatives: [],
                    showVariationLanes: false,
                },
                {
                    ...createTrack({ id: 'child', name: 'Child', kind: 'midi', parentId: 'folder' }),
                    clips: [],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
                {
                    ...createTrack({ id: 'top', name: 'Top', kind: 'midi' }),
                    clips: [],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        const ids = buildTimelineRenderModel().tracks.map((t) => t.id);
        expect(ids).toContain('folder');
        expect(ids).toContain('top');
        expect(ids).not.toContain('child');
    });

    it('uses the folder height (27) for folder tracks and the track height otherwise', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 'f', name: 'F', kind: 'folder' }),
                    clips: [],
                    color: '#000',
                    height: 80,
                    alternatives: [],
                    showVariationLanes: false,
                },
                {
                    ...createTrack({ id: 'm', name: 'M', kind: 'midi' }),
                    clips: [],
                    color: '#000',
                    height: 48,
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        const model = buildTimelineRenderModel();
        expect(model.tracks.find((t) => t.id === 'f')?.height).toBe(27);
        expect(model.tracks.find((t) => t.id === 'm')?.height).toBe(48);
    });
});

describe('buildTimelineRenderModel — variation lane rows', () => {
    const laneTrack = (id: string, kind: 'audio' | 'folder', showVariationLanes: boolean) => ({
        ...createTrack({ id, name: id, kind }),
        clips: [],
        color: '#000',
        height: 64,
        alternatives: [
            { id: `${id}-a`, name: `${id} A`, clips: [] },
            { id: `${id}-b`, name: `${id} B`, clips: [] },
        ],
        showVariationLanes,
    });

    it('gives a lane-enabled track one lane per alternative, so the row below starts after them', () => {
        seedStores({ tracks: [laneTrack('upper', 'audio', true), laneTrack('lower', 'audio', false)] });

        const { tracks } = buildTimelineRenderModel();

        expect(tracks[0]!.variationLanes?.map((lane) => lane.name)).toEqual(['upper A', 'upper B']);
        expect(tracks[1]!.variationLanes).toBeUndefined();
        expect(getRenderedTrackTops(tracks)).toEqual([0, 64 + 2 * VARIATION_LANE_HEIGHT]);
    });

    it('keeps clip and variation geometry while a live automation curve moves the following track', () => {
        seedStores({
            tracks: [
                laneTrack('upper', 'audio', true),
                laneTrack('folder', 'folder', false),
                laneTrack('lower', 'audio', false),
            ],
        });
        const pan: AutomationLane = {
            id: 'pan',
            trackId: 'upper',
            parameterId: 'pan',
            parameterName: 'Pan',
            points: [{ beat: 3, value: -0.75, curve: 'linear', tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: -1,
            maxValue: 1,
        };
        automationStore.set({ lanes: [pan, { ...pan, id: 'folder-pan', trackId: 'folder' }] });
        timelineEditingStore.set(defaultTimelineEditingState);
        try {
            const hidden = buildTimelineRenderModel();
            expect(hidden.tracks[0]?.automationLanes).toBeUndefined();
            expect(getRenderedTrackTops(hidden.tracks)).toEqual([0, 112, 139]);

            toggleInlineAutomation();
            const shown = buildTimelineRenderModel();
            expect(shown.tracks[0]?.height).toBe(64);
            expect(shown.tracks[0]?.variationLanes).toEqual(hidden.tracks[0]?.variationLanes);
            expect(shown.tracks[0]?.automationLanes?.map((lane) => lane.id)).toEqual(['pan']);
            expect(shown.tracks[1]?.automationLanes).toBeUndefined();
            expect(getRenderedTrackTops(shown.tracks)).toEqual([0, 152, 179]);
            const readPan = shown.tracks[0]?.automationLanes?.[0]?.valueAtBeat;
            expect(readPan?.(3)).toBe(-0.75);

            automationStore.set({
                lanes: [{ ...pan, points: [{ beat: 3, value: 0.75, curve: 'linear', tension: 0 }] }],
            });
            const edited = buildTimelineRenderModel();
            expect(edited.tracks[0]?.automationLanes?.[0]?.valueAtBeat(3)).toBe(0.75);
            expect(readPan?.(3)).toBe(-0.75);
        } finally {
            automationStore.set({ lanes: [] });
            timelineEditingStore.set(defaultTimelineEditingState);
        }
    });

    it('leaves a hidden track out of the rows and brings it back when hidden tracks are shown', () => {
        seedStores({
            tracks: [laneTrack('shown', 'audio', false), { ...laneTrack('hidden', 'audio', false), hidden: true }],
        });
        timelineEditingStore.set(defaultTimelineEditingState);
        try {
            expect(buildTimelineRenderModel().tracks.map((track) => track.id)).toEqual(['shown']);

            timelineEditingStore.set({ ...defaultTimelineEditingState, showHiddenTracks: true });
            expect(buildTimelineRenderModel().tracks.map((track) => track.id)).toEqual(['shown', 'hidden']);

            timelineEditingStore.set(defaultTimelineEditingState);
            expect(buildTimelineRenderModel().tracks.map((track) => track.id)).toEqual(['shown']);
        } finally {
            timelineEditingStore.set(defaultTimelineEditingState);
        }
    });

    it('gives a folder row no lanes even when its toggle is on', () => {
        seedStores({ tracks: [laneTrack('f', 'folder', true), laneTrack('after', 'audio', false)] });

        const { tracks } = buildTimelineRenderModel();

        expect(tracks[0]!.variationLanes).toBeUndefined();
        expect(getRenderedTrackTops(tracks)).toEqual([0, 27]);
    });

    it('reprojects stored row heights and clip hit targets when only the display mode changes', () => {
        const fixture = [
            laneTrack('folder', 'folder', false),
            {
                ...laneTrack('upper', 'audio', true),
                height: 80,
                alternatives: [
                    { id: 'alt', name: 'Alternative', clips: [clip({ id: 'alt-clip', startBeat: 2, endBeat: 6 })] },
                ],
            },
            {
                ...laneTrack('lower', 'audio', false),
                height: 48,
                clips: [clip({ id: 'main-clip', startBeat: 8, endBeat: 12 })],
            },
        ];
        seedStores({ tracks: fixture });

        const { tracks: normal } = buildTimelineRenderModel();
        expect(normal.map(({ height }) => height)).toEqual([27, 80, 48]);

        preferencesStoreMock.value = { trackHeight: 'compact' };
        const { tracks: compact } = buildTimelineRenderModel();
        expect(compact.map(({ height }) => height)).toEqual([27, 50, 30]);
        expect(getRenderedTrackTops(compact)).toEqual([0, 27, 101]);
        expect(hitTestClip(4 * 12, 86)).toEqual({ trackId: 'upper', clipId: 'alt-clip' });
        expect(hitTestClip(10 * 12, 110)).toEqual({ trackId: 'lower', clipId: 'main-clip' });

        preferencesStoreMock.value = { trackHeight: 'large' };
        const { tracks: large } = buildTimelineRenderModel();
        expect(large.map(({ height }) => height)).toEqual([27, 120, 72]);
        expect(getRenderedTrackTops(large)).toEqual([0, 27, 171]);
        expect(hitTestClip(4 * 12, 156)).toEqual({ trackId: 'upper', clipId: 'alt-clip' });
        expect(hitTestClip(10 * 12, 180)).toEqual({ trackId: 'lower', clipId: 'main-clip' });
        expect(trackStoreMock.value?.tracks).toBe(fixture);
        expect(fixture.map(({ height }) => height)).toEqual([64, 80, 48]);

        const { tracks: forcedNormal } = buildTimelineRenderModel(undefined, 'normal');
        expect(forcedNormal.map(({ height }) => height)).toEqual([27, 80, 48]);
        expect(buildTimelineRenderModel().tracks.map(({ height }) => height)).toEqual([27, 120, 72]);
    });
});

describe('buildTimelineRenderModel — clip mapping', () => {
    it('falls back to the track colour when the clip has none', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [clip({ id: 'c1', color: '' })],
                    color: '#abc123',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        const mapped = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        expect(mapped.color).toBe('#abc123');
    });

    it('maps midi notes from the midi store onto the clip', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [clip({ id: 'c1' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            midiByClip: { c1: [note({ pitch: 60 }), note({ pitch: 64, startBeat: 1 })] },
        });
        const notes = buildTimelineRenderModel().tracks[0]!.clips[0]!.midiNotes;
        expect(notes.map((n) => n.pitch)).toEqual([60, 64]);
    });

    it.each([
        ['builtin-drum-kit', true],
        ['toaster', true],
        ['builtin-synth', false],
    ])('carries note velocities and marks every clip of a track on %s as drum notes: %s', (type, drum) => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    devices: [{ id: 'd1', name: 'Instrument', type, bypassed: false, parameterValues: {} }],
                    clips: [clip({ id: 'c1' })],
                    alternatives: [{ id: 'alt', name: 'Alternative 1', clips: [] }],
                    activeAlternativeId: 'alt',
                    showVariationLanes: true,
                },
            ],
            midiByClip: { c1: [note({ velocity: 37 })] },
        });

        const track = buildTimelineRenderModel().tracks[0]!;

        expect(track.clips[0]!.midiNotes.map((n) => n.velocity)).toEqual([37]);
        expect(track.clips[0]!.drumNotes).toBe(drum);
        expect(track.variationLanes![0]!.clips[0]!.drumNotes).toBe(drum);
    });

    // Playback, audition and live input send a pad child's notes to the parent's Toaster, whatever
    // instrument the child holds itself.
    it.each([
        { parentDevice: 'toaster', childDevices: [], drum: true },
        { parentDevice: 'toaster', childDevices: ['builtin-synth'], drum: true },
        { parentDevice: 'builtin-synth', childDevices: [], drum: false },
        { parentDevice: null, childDevices: [], drum: false },
    ])(
        'marks a child of a folder on $parentDevice holding $childDevices as drum notes: $drum',
        ({ parentDevice, childDevices, drum }) => {
            const device = (id: string, type: string) => ({
                id,
                name: type,
                type,
                bypassed: false,
                parameterValues: {},
            });
            seedStores({
                tracks: [
                    {
                        ...createTrack({ id: 'kit', name: 'Kit', kind: 'folder' }),
                        devices: parentDevice ? [device('p1', parentDevice)] : [],
                    },
                    {
                        ...createTrack({ id: 'pad', name: 'Closed HH', kind: 'midi' }),
                        parentId: 'kit',
                        devices: childDevices.map((type, index) => device(`c${index}`, type)),
                        clips: [clip({ id: 'c1' })],
                    },
                ],
                midiByClip: { c1: [note({})] },
            });

            const pad = buildTimelineRenderModel().tracks.find((track) => track.id === 'pad');

            expect(pad!.clips[0]!.drumNotes).toBe(drum);
        }
    );

    it('marks a clip linked when it is a linked instance or has a parentClipId', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [
                        clip({ id: 'c1', isLinkedInstance: true }),
                        clip({ id: 'c2', parentClipId: 'c1' }),
                        clip({ id: 'c3' }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        const clips = buildTimelineRenderModel().tracks[0]!.clips;
        expect(clips.find((c) => c.id === 'c1')?.isLinkedInstance).toBe(true);
        expect(clips.find((c) => c.id === 'c2')?.isLinkedInstance).toBe(true);
        expect(clips.find((c) => c.id === 'c3')?.isLinkedInstance).toBe(false);
    });

    it('appends ghost clips for the track and marks them isGhost', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            ghostClips: [
                clip({
                    id: 'g1',
                    trackId: 't',
                    name: 'ghost',
                    startBeat: 8,
                    endBeat: 12,
                    type: 'audio',
                    color: '',
                }),
            ],
        });
        const clips = buildTimelineRenderModel().tracks[0]!.clips;
        expect(clips[0]!.id).toBe('g1');
        expect(clips[0]!.isGhost).toBe(true);
        expect(clips[0]!.startBeat).toBe(8);
    });
});

describe('buildTimelineRenderModel — recording overlay', () => {
    it('extends a recording clip’s endBeat to the live playhead position', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [clip({ id: 'rec', startBeat: 0, endBeat: 2, type: 'audio' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            transport: { isRecording: true },
        });
        playheadPositionRef.current = 7;
        activeRecordingRef.current = ['rec'];
        const model = buildTimelineRenderModel();
        expect(model.dataDirty).toBe(true);
        expect(model.tracks[0]!.clips[0]!.endBeat).toBe(7);
    });

    it('clamps the recording endBeat to at least the clip start', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [clip({ id: 'rec', startBeat: 5, endBeat: 6, type: 'audio' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            transport: { isRecording: true },
        });
        playheadPositionRef.current = 1;
        activeRecordingRef.current = ['rec'];
        expect(buildTimelineRenderModel().tracks[0]!.clips[0]!.endBeat).toBe(5);
    });
});

describe('buildTimelineRenderModel — drag preview', () => {
    it('repositions clips present in the drag preview and leaves others in place', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [clip({ id: 'c1' }), clip({ id: 'c2', startBeat: 8, endBeat: 12 })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        clipDragPreviewRef.current = {
            positions: new Map([['c1', { trackId: 't', startBeat: 100, endBeat: 104 }]]),
            originals: new Map(),
        };
        const clips = buildTimelineRenderModel().tracks[0]!.clips;
        expect(clips.find((c) => c.id === 'c1')?.startBeat).toBe(100);
        expect(clips.find((c) => c.id === 'c2')?.startBeat).toBe(8);
        expect(buildTimelineRenderModel().dataDirty).toBe(true);
    });

    it('returns the unchanged model when the preview is empty', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [clip({ id: 'c1' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        clipDragPreviewRef.current = { positions: new Map(), originals: new Map() };
        expect(buildTimelineRenderModel().tracks[0]!.clips[0]!.startBeat).toBe(0);
    });
});

describe('buildTimelineRenderModel — variation lanes', () => {
    it('builds variation-lane clips when the track shows variation lanes', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [],
                    color: '#000',
                    showVariationLanes: true,
                    alternatives: [
                        { id: 'alt-1', name: 'Alt 1', clips: [clip({ id: 'altclip', startBeat: 0, endBeat: 2 })] },
                    ],
                },
            ],
        });
        const track = buildTimelineRenderModel().tracks[0]!;
        expect(track.variationLanes).toHaveLength(1);
        expect(track.variationLanes?.[0]!.clips[0]!.id).toBe('altclip');
    });

    describe('the active alternative holds the track clips, not its stored copy', () => {
        // The stored copy of the active alternative is only refreshed on switch or
        // create, so after a main-row edit it still holds the clips as they were.
        const seedStaleActiveCopy = () =>
            seedStores({
                tracks: [
                    {
                        ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                        clips: [clip({ id: 'live', startBeat: 8, endBeat: 12 })],
                        color: '#000',
                        showVariationLanes: true,
                        activeAlternativeId: 'alt-active',
                        alternatives: [
                            {
                                id: 'alt-active',
                                name: 'Alternative 1',
                                clips: [clip({ id: 'removed', startBeat: 0, endBeat: 4 })],
                            },
                            {
                                id: 'alt-parked',
                                name: 'Alternative 2',
                                clips: [clip({ id: 'parked', startBeat: 16, endBeat: 20 })],
                            },
                        ],
                    },
                ],
            });

        it('keeps a clip removed from the main row out of the active lane and shows one added there', () => {
            seedStaleActiveCopy();

            const { variationLanes } = buildTimelineRenderModel().tracks[0]!;

            expect(variationLanes?.map((lane) => [lane.id, lane.clips.map((item) => item.id)])).toEqual([
                ['alt-active', ['live']],
                ['alt-parked', ['parked']],
            ]);
        });

        it('lets a click land on the live clip in the active lane and not where the removed clip was', () => {
            seedStaleActiveCopy();
            const { height } = buildTimelineRenderModel().tracks[0]!;
            const activeLaneY = height + VARIATION_LANE_HEIGHT / 2;
            const parkedLaneY = height + VARIATION_LANE_HEIGHT * 1.5;
            const atBeat = (beat: number) => beat * 12;

            expect(hitTestClip(atBeat(2), activeLaneY)).toBeNull();
            expect(hitTestClip(atBeat(10), activeLaneY)).toEqual({ clipId: 'live', trackId: 't' });
            expect(hitTestClip(atBeat(18), parkedLaneY)).toEqual({ clipId: 'parked', trackId: 't' });
        });
    });

    it('omits variation lanes when showVariationLanes is false', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [],
                    color: '#000',
                    showVariationLanes: false,
                    alternatives: [{ id: 'alt-1', name: 'Alt 1', clips: [] }],
                },
            ],
        });
        expect(buildTimelineRenderModel().tracks[0]!.variationLanes).toBeUndefined();
    });
});

describe('buildTimelineRenderModel — inline midi note preview', () => {
    it('overlays a pending note edit (pitch + startBeat) onto the matching clip note', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [clip({ id: 'c1' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            midiByClip: { c1: [note({ id: 'n1', pitch: 60, startBeat: 0 })] },
        });
        inlineMidiNotePreviewRef.current = { clipId: 'c1', noteId: 'n1', pitch: 72, startBeat: 2 };
        const n = buildTimelineRenderModel().tracks[0]!.clips[0]!.midiNotes[0]!;
        expect(n.pitch).toBe(72);
        expect(n.startBeat).toBe(2);
    });

    it('leaves notes unchanged when the preview targets a non-existent note', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [clip({ id: 'c1' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            midiByClip: { c1: [note({ pitch: 60, startBeat: 0 })] },
        });
        inlineMidiNotePreviewRef.current = { clipId: 'c1', noteId: 'missing', pitch: 72, startBeat: 2 };
        expect(buildTimelineRenderModel().tracks[0]!.clips[0]!.midiNotes[0]!.pitch).toBe(60);
    });

    it('leaves the model unchanged when the note preview targets a clip that is not on any track', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [clip({ id: 'c1' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            midiByClip: { c1: [note({ pitch: 60, startBeat: 0 })] },
        });
        inlineMidiNotePreviewRef.current = { clipId: 'other-clip', noteId: 'n1', pitch: 72, startBeat: 2 };
        expect(buildTimelineRenderModel().tracks[0]!.clips[0]!.midiNotes[0]!.pitch).toBe(60);
    });
});

describe('buildTimelineRenderModel — recording overlay cache', () => {
    it('uses the fast path (mutating endBeat in place) when called again with the same model and rec clip set', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [clip({ id: 'rec', startBeat: 0, endBeat: 2, type: 'audio' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            transport: { isRecording: true },
        });
        const recClips = ['rec'];
        activeRecordingRef.current = recClips;
        playheadPositionRef.current = 5;
        const first = buildTimelineRenderModel();
        expect(first.tracks[0]!.clips[0]!.endBeat).toBe(5);

        // Same recClips array identity, same underlying cached model → fast path.
        playheadPositionRef.current = 9;
        const second = buildTimelineRenderModel();
        expect(second.tracks[0]!.clips[0]!.endBeat).toBe(9);
        expect(second.dataDirty).toBe(true);
    });

    it('keeps non-recording clips on a track that also has a recording clip untouched', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [
                        clip({ id: 'other', startBeat: 0, endBeat: 2, type: 'audio' }),
                        clip({ id: 'rec', startBeat: 4, endBeat: 6, type: 'audio' }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            transport: { isRecording: true },
        });
        activeRecordingRef.current = ['rec'];
        playheadPositionRef.current = 10;
        const model = buildTimelineRenderModel();
        const byId = new Map(model.tracks[0]!.clips.map((c) => [c.id, c]));
        expect(byId.get('rec')?.endBeat).toBe(10);
        expect(byId.get('other')?.endBeat).toBe(2);
    });

    it('reports a drift warning once when transport says not-recording but the rec ref still holds clips', () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [clip({ id: 'rec', startBeat: 0, endBeat: 2, type: 'audio' })],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
            transport: { isRecording: false },
        });
        activeRecordingRef.current = ['rec'];

        buildTimelineRenderModel();
        buildTimelineRenderModel();
        // The one-shot latch reports the drift only on the first frame.
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]![0]).toContain('drift detected');

        // Resetting the rec ref clears the latch so a future drift is reported again.
        activeRecordingRef.current = [];
        buildTimelineRenderModel();
        activeRecordingRef.current = ['rec'];
        buildTimelineRenderModel();
        expect(warnSpy).toHaveBeenCalledTimes(2);
        warnSpy.mockRestore();
    });
});

describe('buildTimelineRenderModel — drag preview offsets', () => {
    it('falls back to the base clip offsets when the preview position omits them', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
                    clips: [
                        clip({
                            id: 'c1',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'audio',
                            audioOffsetBeats: 1.5,
                            midiOffsetBeats: 0.5,
                        }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        clipDragPreviewRef.current = {
            // Position supplies new beats but no offsets → must inherit base offsets.
            positions: new Map([['c1', { trackId: 't', startBeat: 100, endBeat: 104 }]]),
            originals: new Map(),
        };
        const mapped = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        expect(mapped.startBeat).toBe(100);
        expect(mapped.endBeat).toBe(104);
        expect(mapped.audioOffsetBeats).toBe(1.5);
        expect(mapped.midiOffsetBeats).toBe(0.5);
    });

    it('keeps clips not present in the drag preview in their original order', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
                    clips: [
                        clip({ id: 'c1', startBeat: 0, endBeat: 4 }),
                        clip({ id: 'c2', startBeat: 8, endBeat: 12 }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        clipDragPreviewRef.current = {
            positions: new Map([['c1', { trackId: 't', startBeat: 50, endBeat: 54 }]]),
            originals: new Map(),
        };
        const ids = buildTimelineRenderModel().tracks[0]!.clips.map((c) => c.id);
        expect(ids).toEqual(['c1', 'c2']);
    });

    it('computes audioProgramme when activeCompRegions is empty and a take has selected: true', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({ id: 'clip-1', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'buf-1' }),
                        clip({ id: 'clip-2', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'buf-2' }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        takeLaneStoreMock.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                        { id: 'take-2', clipId: 'clip-2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: true },
                    ],
                    activeCompRegions: [],
                },
            ],
        };

        const model = buildTimelineRenderModel();
        const mappedClips = model.tracks[0]!.clips;
        expect(mappedClips.find((c) => c.id === 'clip-1')?.audioProgramme).toEqual([]);
        const clip2Model = mappedClips.find((c) => c.id === 'clip-2');
        expect(clip2Model?.audioProgramme).toEqual([
            {
                startBeat: 0,
                endBeat: 8,
                audioOffsetBeats: undefined,
                audioOffsetSeconds: undefined,
                audioLoopStartSeconds: undefined,
                audioLoopPassEntrySeconds: undefined,
                audioLoopPassOriginBeat: undefined,
                loopOriginBeat: undefined,
                clipStartTempo: 120,
                stretchRatio: undefined,
                stretchMode: undefined,
                loopEnabled: undefined,
                loopLength: undefined,
            },
        ]);
    });

    it('computes partial and offset audioProgramme parts when activeCompRegions is empty and a partial take has selected: true', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({
                            id: 'rec',
                            startBeat: 0,
                            endBeat: 8,
                            type: 'audio',
                            audioBufferId: 'buf-rec',
                            audioOffsetSeconds: 0,
                        }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        takeLaneStoreMock.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        {
                            id: 'take-pass',
                            clipId: 'rec',
                            name: 'Pass 2',
                            startBeat: 0,
                            endBeat: 4,
                            sourceOffsetBeats: 4,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [],
                },
            ],
        };

        const model = buildTimelineRenderModel();
        const recModel = model.tracks[0]!.clips.find((c) => c.id === 'rec');
        expect(recModel?.audioProgramme).toEqual([
            expect.objectContaining({
                startBeat: 0,
                endBeat: 4,
                audioOffsetBeats: 4,
                audioOffsetSeconds: 2,
                clipStartTempo: 120,
            }),
            expect.objectContaining({
                startBeat: 4,
                endBeat: 8,
                audioOffsetBeats: 4,
                audioOffsetSeconds: 2,
                clipStartTempo: 120,
            }),
        ]);
    });

    it('leaves audioProgramme undefined when activeCompRegions is empty and no take is selected', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({ id: 'clip-1', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'buf-1' }),
                        clip({ id: 'clip-2', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'buf-2' }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        takeLaneStoreMock.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                        { id: 'take-2', clipId: 'clip-2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: false },
                    ],
                    activeCompRegions: [],
                },
            ],
        };

        const model = buildTimelineRenderModel();
        expect(model.tracks[0]!.clips.every((part) => part.audioProgramme === undefined)).toBe(true);
    });

    it('prefers activeCompRegions over take.selected in buildTimelineRenderModel', () => {
        seedStores({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'Audio', kind: 'audio' }),
                    clips: [
                        clip({ id: 'clip-1', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'buf-1' }),
                        clip({ id: 'clip-2', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'buf-2' }),
                    ],
                    color: '#000',
                    alternatives: [],
                    showVariationLanes: false,
                },
            ],
        });
        takeLaneStoreMock.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: true },
                        { id: 'take-2', clipId: 'clip-2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: false },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-2' }],
                },
            ],
        };

        const model = buildTimelineRenderModel();
        const mappedClips = model.tracks[0]!.clips;
        expect(mappedClips.find((c) => c.id === 'clip-1')?.audioProgramme).toEqual([]);
        expect(mappedClips.find((c) => c.id === 'clip-2')?.audioProgramme).toEqual([
            expect.objectContaining({ startBeat: 0, endBeat: 8, clipStartTempo: 120 }),
        ]);
    });

    it('attaches warp state onto audio clips and invalidates cache when warpStateStore changes', () => {
        const audioClip = clip({ id: 'w1', type: 'audio', audioBufferId: 'buf-w1', startBeat: 0, endBeat: 4 });
        seedStores({
            tracks: [{ ...createTrack({ id: 't', name: 'Audio', kind: 'audio' }), clips: [audioClip] }],
        });
        const initialWarp = {
            enabled: true,
            originalTempo: 120,
            stretchMode: 'repitch',
            markers: [
                { id: 'm0', originalBeat: 0, warpedBeat: 0 },
                { id: 'm1', originalBeat: 2, warpedBeat: 3 },
            ],
        };
        warpStateStoreMock.value = { states: { w1: initialWarp } };

        const first = buildTimelineRenderModel();
        const firstTracks = first.tracks;
        expect(first.tracks[0]!.clips[0]!.warp).toBe(initialWarp);

        const updatedWarp = {
            ...initialWarp,
            markers: [
                { id: 'm0', originalBeat: 0, warpedBeat: 0 },
                { id: 'm1', originalBeat: 2, warpedBeat: 3.5 },
            ],
        };
        warpStateStoreMock.value = { states: { w1: updatedWarp } };

        const second = buildTimelineRenderModel();
        expect(second.tracks).not.toBe(firstTracks);
        expect(second.tracks[0]!.clips[0]!.warp).toBe(updatedWarp);
    });
});

describe('buildTimelineRenderModel — drag preview loop anchors', () => {
    const midiTrack = () => ({
        ...createTrack({ id: 't', name: 'T', kind: 'midi' }),
        color: '#000',
        alternatives: [],
        showVariationLanes: false,
    });
    const audioTrack = () => ({
        ...createTrack({ id: 't', name: 'T', kind: 'audio' }),
        color: '#000',
        alternatives: [],
        showVariationLanes: false,
    });
    const loopedAudioClip = (overrides: Partial<TestClip>): TestClip =>
        clip({
            id: 'looped',
            type: 'audio',
            audioBufferId: 'buffer',
            loopEnabled: true,
            loopLength: 4,
            audioOffsetSeconds: 0.5,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0.25,
            audioLoopPassOriginBeat: 0,
            loopOriginBeat: 0,
            ...overrides,
        });
    const risingNotes = [
        note({ id: 'n1', pitch: 60, startBeat: 0, duration: 0.5 }),
        note({ id: 'n2', pitch: 62, startBeat: 1, duration: 0.5 }),
        note({ id: 'n3', pitch: 64, startBeat: 2, duration: 0.5 }),
        note({ id: 'n4', pitch: 66, startBeat: 3, duration: 0.5 }),
    ];
    const frame = { x: 0, width: 9 * 25, contentTop: 19, contentHeight: 56 };
    const window = { minPitch: 60, maxPitch: 66, pitchRange: 6, rowHeight: 8 };

    function loopSeams(
        emitted: Pick<ClipRenderModel, 'startBeat' | 'endBeat' | 'loopLength' | 'loopOriginBeat'>
    ): number[] {
        const { loopLengthBeats, iterationCount } = projectClipLoopExpansion({
            clipDurationBeats: emitted.endBeat - emitted.startBeat,
            configuredLoopLengthBeats: emitted.loopLength,
            loopEnabled: true,
        });
        const { firstPassStartBeat, passCount } = resolveClipLoopPassGrid({
            startBeat: emitted.startBeat,
            endBeat: emitted.endBeat,
            loopOriginBeat: emitted.loopOriginBeat,
            loopEnabled: true,
            loopLengthBeats,
            iterationCount,
        });
        const seams: number[] = [];
        for (let pass = 0; pass < passCount; pass += 1) {
            const seam = firstPassStartBeat + pass * loopLengthBeats;
            if (seam > emitted.startBeat + 1e-9 && seam < emitted.endBeat - 1e-9) {
                seams.push(seam);
            }
        }
        return seams;
    }

    function previewShapes(emitted: ClipRenderModel) {
        const shapes: Array<{ x: number; y: number; width: number; height: number; strength: number }> = [];
        forEachMidiPreviewShape(emitted, { frame, window }, {}, (shape) => {
            shapes.push({
                x: shape.x,
                y: shape.y,
                width: shape.width,
                height: shape.height,
                strength: shape.strength,
            });
        });
        return shapes.sort((first, second) => first.x - second.x || first.y - second.y);
    }

    it('moves a trimmed looped MIDI clip’s seams and note geometry with the drag preview', () => {
        seedStores({
            tracks: [
                {
                    ...midiTrack(),
                    clips: [
                        clip({
                            id: 'trimmed',
                            startBeat: 6,
                            endBeat: 15,
                            loopEnabled: true,
                            loopLength: 4,
                            loopOriginBeat: 3,
                            midiOffsetBeats: 3,
                        }),
                    ],
                },
            ],
            midiByClip: { trimmed: risingNotes },
        });
        const committedModel = buildTimelineRenderModel();
        const committed = committedModel.tracks[0]!.clips[0]!;
        const committedSeams = loopSeams(committed);
        const committedShapes = previewShapes(committed);
        expect(committedSeams).toEqual([7, 11]);
        expect(committedShapes.length).toBeGreaterThan(0);

        seedStores({
            tracks: [
                {
                    ...midiTrack(),
                    clips: [
                        clip({
                            id: 'trimmed',
                            startBeat: 3,
                            endBeat: 12,
                            loopEnabled: true,
                            loopLength: 4,
                            loopOriginBeat: 0,
                            midiOffsetBeats: 3,
                        }),
                    ],
                },
            ],
            midiByClip: { trimmed: risingNotes },
        });
        clipDragPreviewRef.current = {
            positions: new Map([['trimmed', { trackId: 't', startBeat: 6, endBeat: 15 }]]),
            originals: new Map(),
        };

        const previewModel = buildTimelineRenderModel();
        const preview = previewModel.tracks[0]!.clips[0]!;
        expect([preview.startBeat, preview.endBeat]).toEqual([6, 15]);
        expect(loopSeams(preview)).toEqual(committedSeams);
        expect(previewShapes(preview)).toEqual(committedShapes);
        expect(preview.loopOriginBeat).toBe(committed.loopOriginBeat);
    });

    it('moves a looped audio clip’s seams and loop anchors with the drag preview', () => {
        seedStores({
            tracks: [
                {
                    ...audioTrack(),
                    clips: [
                        loopedAudioClip({
                            startBeat: 6,
                            endBeat: 15,
                            loopOriginBeat: 3,
                            audioLoopPassOriginBeat: 3,
                        }),
                    ],
                },
            ],
        });
        const committed = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        const committedSeams = loopSeams(committed);
        expect(committedSeams).toEqual([7, 11]);
        expect(committed.loopOriginBeat).toBe(3);
        expect(committed.audioLoopPassOriginBeat).toBe(3);

        seedStores({ tracks: [{ ...audioTrack(), clips: [loopedAudioClip({ startBeat: 3, endBeat: 12 })] }] });
        clipDragPreviewRef.current = {
            positions: new Map([['looped', { trackId: 't', startBeat: 6, endBeat: 15 }]]),
            originals: new Map(),
        };

        const preview = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        expect([preview.startBeat, preview.endBeat]).toEqual([6, 15]);
        expect(loopSeams(preview)).toEqual(committedSeams);
        expect(preview.loopOriginBeat).toBe(committed.loopOriginBeat);
        expect(preview.audioLoopPassOriginBeat).toBe(committed.audioLoopPassOriginBeat);
    });

    it('keeps explicit preview anchors and an in-place preview’s base anchors', () => {
        const base = loopedAudioClip({ startBeat: 0, endBeat: 8 });
        seedStores({ tracks: [{ ...audioTrack(), clips: [base] }] });
        clipDragPreviewRef.current = {
            positions: new Map([
                ['looped', { trackId: 't', startBeat: 4, endBeat: 12, loopOriginBeat: 1, audioLoopPassOriginBeat: 1 }],
            ]),
            originals: new Map(),
        };
        const explicit = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        expect(explicit.loopOriginBeat).toBe(1);
        expect(explicit.audioLoopPassOriginBeat).toBe(1);

        seedStores({ tracks: [{ ...audioTrack(), clips: [base] }] });
        clipDragPreviewRef.current = {
            positions: new Map([['looped', { trackId: 't', startBeat: 0, endBeat: 8 }]]),
            originals: new Map(),
        };
        const inPlace = buildTimelineRenderModel().tracks[0]!.clips[0]!;
        expect(inPlace.loopOriginBeat).toBe(0);
        expect(inPlace.audioLoopPassOriginBeat).toBe(0);
    });
});

describe('buildTimelineRenderModel — solo dimming', () => {
    function audioTrack(
        id: string,
        overrides: Partial<TrackStoreState['tracks'][number]> = {}
    ): TrackStoreState['tracks'][number] {
        return { ...createTrack({ id, name: id, kind: 'audio' }), ...overrides };
    }

    function drawnMuted(): Record<string, boolean> {
        return Object.fromEntries(buildTimelineRenderModel().tracks.map((track) => [track.id, track.muted]));
    }

    it('draws the tracks a solo silences as muted and leaves the soloed track as it was', () => {
        seedStores({ tracks: [audioTrack('lead', { soloed: true }), audioTrack('other')] });

        expect(drawnMuted()).toEqual({ lead: false, other: true });
    });

    it('leaves a solo-safe track and a track routed into a soloed bus as they were', () => {
        seedStores({
            tracks: [
                { ...createTrack({ id: 'group', name: 'Group', kind: 'bus' }), soloed: true },
                audioTrack('feeder', { outputId: 'group' }),
                audioTrack('safe', { soloSafe: true }),
                audioTrack('other'),
            ],
        });

        expect(drawnMuted()).toEqual({ group: false, feeder: false, safe: false, other: true });
    });

    it('dims the others when the soloed track is not visible', () => {
        seedStores({ tracks: [audioTrack('hidden-lead', { soloed: true, hidden: true }), audioTrack('other')] });

        expect(drawnMuted()).toEqual({ other: true });
    });

    it('restores the others when the solo is taken off', () => {
        seedStores({ tracks: [audioTrack('lead', { soloed: true }), audioTrack('other')] });
        expect(drawnMuted()).toEqual({ lead: false, other: true });

        seedStores({ tracks: [audioTrack('lead'), audioTrack('other')] });

        expect(drawnMuted()).toEqual({ lead: false, other: false });
    });

    it('keeps a muted track muted without a solo and a soloed muted track muted in SIP', () => {
        seedStores({ tracks: [audioTrack('quiet', { muted: true }), audioTrack('other')] });
        expect(drawnMuted()).toEqual({ quiet: true, other: false });

        seedStores({ tracks: [audioTrack('quiet', { muted: true, soloed: true }), audioTrack('other')] });

        expect(drawnMuted()).toEqual({ quiet: true, other: true });
    });

    it('dims the tracks outside a soloed VCA group and leaves its member as it was', () => {
        seedStores({
            tracks: [
                { ...createTrack({ id: 'vca', name: 'VCA', kind: 'vca' }), soloed: true },
                audioTrack('member', { vcaGroupId: 'vca' }),
                audioTrack('other'),
            ],
        });

        expect(drawnMuted()).toMatchObject({ member: false, other: true });
    });

    it('does not dim a soloed track for the mute of its VCA group', () => {
        seedStores({
            tracks: [
                { ...createTrack({ id: 'vca', name: 'VCA', kind: 'vca' }), muted: true },
                audioTrack('member', { soloed: true, vcaGroupId: 'vca' }),
            ],
        });

        expect(drawnMuted().member).toBe(false);
    });

    it('rebuilds the model when only the solo mode changes', () => {
        seedStores({ tracks: [audioTrack('lead', { soloed: true }), audioTrack('other')] });
        try {
            const sip = buildTimelineRenderModel();

            soloModeStore.set({ soloMode: 'pfl' });

            expect(buildTimelineRenderModel()).not.toBe(sip);
        } finally {
            soloModeStore.set(defaultSoloModeState);
        }
    });

    it('does not derive the solo again for a rebuild caused only by scrolling', () => {
        seedStores({ tracks: [audioTrack('lead', { soloed: true }), audioTrack('other')] });
        vi.mocked(readLiveAudibility).mockClear();
        const first = buildTimelineRenderModel();
        expect(readLiveAudibility).toHaveBeenCalledTimes(1);

        timelineViewStoreMock.value = { pixelsPerBeat: 12, scrollX: 240, scrollY: 0 };
        const scrolled = buildTimelineRenderModel();

        expect(scrolled).not.toBe(first);
        expect(scrolled.tracks.map((track) => track.muted)).toEqual([false, true]);
        expect(readLiveAudibility).toHaveBeenCalledTimes(1);
    });
});

describe('frozen clip status projection', () => {
    it.each([
        { kind: 'audio' as const, status: 'frozen' as const, expected: 'frozen' },
        { kind: 'midi' as const, status: 'stale' as const, expected: 'stale' },
        { kind: 'audio' as const, status: 'unfrozen' as const, expected: undefined },
    ])('projects $status from the $kind track onto its actual clip', ({ kind, status, expected }) => {
        const freezeState =
            status === 'unfrozen'
                ? { status }
                : { status, freezeId: 'freeze', frozenBufferId: 'buffer' };
        seedStores({
            tracks: [{
                ...createTrack({ id: 'freeze-track', name: 'Track', kind }),
                freezeState,
                clips: [clip({ id: 'actual' })],
            }],
        });

        expect(buildTimelineRenderModel().tracks[0]!.clips[0]).toMatchObject({
            id: 'actual',
            freezeStatus: expected,
        });
    });
});
