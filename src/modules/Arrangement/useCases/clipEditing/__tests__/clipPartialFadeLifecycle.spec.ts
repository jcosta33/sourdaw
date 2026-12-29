import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import { resolveNativeBacteriaModAssignments } from '#/modules/Bacteria/useCases';

import { type TempoTimeline } from '../../../models/TempoTimeline';
import { normalizeTrack, type Clip } from '../../../models/Track';
import { createTrackFreezeSourceSignature } from '../../../services/createTrackFreezeSourceSignature';
import { isExactClipSnapshot } from '../../../stores/isExactClipSnapshot';
import { decodeTrackSnapshot } from '../../../stores/trackSnapshotDecode';
import { trackStore } from '../../../stores/trackStore';
import { crossfadeClips } from '../crossfadeClips';
import { prepareClipSplit } from '../prepareClipSplit';
import { projectClipFields } from '../projectClipFields';
import { reverseClip } from '../reverseClip';
import { setClipFade } from '../setClipFade';
import { stripCutEdgeMicroFades } from '../stripCutEdgeMicroFades';

vi.mock('#/modules/AudioEngine/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/AudioEngine/useCases')>()),
    getCachedAudioBuffer: vi.fn(),
    cacheAudioBuffer: vi.fn(),
}));

vi.mock('#/modules/Knead/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/Knead/useCases')>()),
    clearClipPitchAnalysis: vi.fn(),
}));

const flatTimeline: TempoTimeline = {
    secondsAtBeat: (beat) => beat * 0.5,
    beatAtSeconds: (seconds) => seconds * 2,
    tempoAtBeat: () => 120,
};

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Audio',
        startBeat: 0,
        endBeat: 10,
        type: 'audio',
        audioBufferId: 'buf-1',
        audioOffsetBeats: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function seedTrack(clips: Clip[]) {
    const track = normalizeTrack({ id: 'track-1', name: 'Audio', kind: 'audio', clips });
    trackStore.set({ tracks: [track], selectedTrackId: 'track-1' });
    return track;
}

describe('partial clip fade lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal(
            'AudioBuffer',
            class MockAudioBuffer {
                numberOfChannels: number;
                length: number;
                sampleRate: number;
                duration: number;
                private readonly channels: Float32Array[];
                constructor(options: { numberOfChannels: number; length: number; sampleRate: number }) {
                    this.numberOfChannels = options.numberOfChannels;
                    this.length = options.length;
                    this.sampleRate = options.sampleRate;
                    this.duration = options.length / options.sampleRate;
                    this.channels = Array.from(
                        { length: options.numberOfChannels },
                        () => new Float32Array(options.length)
                    );
                }
                getChannelData(channel: number) {
                    return this.channels[channel]!;
                }
            }
        );
        vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) => {
            if (bufferId !== 'buf-1') {
                return null;
            }
            return {
                numberOfChannels: 1,
                length: 480_000,
                sampleRate: 48_000,
                duration: 10,
                getChannelData: () => new Float32Array(480_000),
            } as unknown as AudioBuffer;
        });
    });

    it('prepareClipSplit preserves continuous fade levels across a split inside a fade-out', () => {
        const clip = makeAudioClip({ startBeat: 0, endBeat: 10, fadeOutBeats: 4 });
        const track = seedTrack([clip]);

        const prepared = prepareClipSplit({
            clipId: 'clip-1',
            splitBeat: 8,
            rightClipId: 'clip-2',
            resolvedSplitBeat: 8,
            owners: { tracks: [track], takeLanes: [], automationLanes: [], timeline: flatTimeline },
        });

        expect(prepared).not.toBeNull();
        expect(prepared!.next.leftClip.fadeOutBeats).toBeCloseTo(2, 10);
        expect(prepared!.next.leftClip.fadeOutEndGain).toBeCloseTo(0.5, 10);
        expect(prepared!.next.rightClip!.fadeOutBeats).toBeCloseTo(2, 10);
        expect(prepared!.next.rightClip!.fadeOutStartGain).toBeCloseTo(0.5, 10);
        expect(Object.hasOwn(prepared!.next.rightClip!, 'fadeOutEndGain')).toBe(false);
    });

    it('setClipFade and projectClipFields strip partial endpoints when a side changes or zeroes', () => {
        seedTrack([
            makeAudioClip({
                fadeInBeats: 2,
                fadeOutBeats: 2,
                fadeInEndGain: 0.5,
                fadeOutStartGain: 0.5,
            }),
        ]);

        expect(setClipFade('clip-1', 2, 3)).toBe(true);
        const afterSet = trackStore.value!.tracks[0]!.clips[0]!;
        expect(afterSet.fadeInEndGain).toBe(0.5);
        expect(Object.hasOwn(afterSet, 'fadeOutStartGain')).toBe(false);

        const projected = normalizeTrack({
            id: 'track-1',
            name: 'Audio',
            kind: 'audio',
            clips: [makeAudioClip({ fadeInBeats: 2, fadeOutBeats: 2, fadeInEndGain: 0.5, fadeOutStartGain: 0.5 })],
        });
        projectClipFields(
            { type: 'setClipFade', payload: { clipId: 'clip-1', fadeInBeats: 0, fadeOutBeats: 2 } },
            projected
        );
        expect(Object.hasOwn(projected.clips[0]!, 'fadeInEndGain')).toBe(false);
        expect(projected.clips[0]!.fadeOutStartGain).toBe(0.5);
    });

    it('reverseClip swaps partial fade endpoints symmetrically', () => {
        seedTrack([
            makeAudioClip({
                startBeat: 0,
                endBeat: 4,
                fadeInBeats: 2,
                fadeOutBeats: 1,
                fadeInStartGain: 0.2,
                fadeInEndGain: 0.7,
                fadeOutStartGain: 0.8,
            }),
        ]);

        expect(reverseClip('clip-1', 'buf-rev')).toBe(true);
        const reversed = trackStore.value!.tracks[0]!.clips[0]!;
        expect(Object.hasOwn(reversed, 'fadeInStartGain')).toBe(false);
        expect(reversed.fadeInEndGain).toBe(0.8);
        expect(reversed.fadeOutStartGain).toBe(0.7);
        expect(reversed.fadeOutEndGain).toBe(0.2);
    });

    it('crossfadeClips strips partial endpoints only on the crossfaded edges', () => {
        seedTrack([
            makeAudioClip({
                id: 'a',
                startBeat: 0,
                endBeat: 4,
                fadeInBeats: 2,
                fadeInEndGain: 0.5,
                fadeOutBeats: 2,
                fadeOutStartGain: 0.4,
            }),
            makeAudioClip({
                id: 'b',
                startBeat: 4,
                endBeat: 8,
                fadeInBeats: 2,
                fadeInStartGain: 0.3,
                fadeOutBeats: 2,
                fadeOutEndGain: 0.6,
            }),
        ]);

        expect(crossfadeClips('a', 'b', 0.5)).toBe(true);
        const [a, b] = trackStore.value!.tracks[0]!.clips;
        expect(a!.fadeInEndGain).toBe(0.5);
        expect(Object.hasOwn(a!, 'fadeOutStartGain')).toBe(false);
        expect(Object.hasOwn(b!, 'fadeInStartGain')).toBe(false);
        expect(b!.fadeOutEndGain).toBe(0.6);
    });

    it('validates partial fade gains in isExactClipSnapshot and decodeTrackSnapshot', () => {
        const valid = makeAudioClip({ fadeOutStartGain: 0.5 });
        const invalid = makeAudioClip({ fadeOutStartGain: 1.2 });
        expect(isExactClipSnapshot(valid, 'clip-1', 'track-1')).toBe(true);
        expect(isExactClipSnapshot(invalid, 'clip-1', 'track-1')).toBe(false);

        const decoded = decodeTrackSnapshot(
            normalizeTrack({
                id: 'track-1',
                name: 'Audio',
                kind: 'audio',
                clips: [valid, { ...invalid, id: 'clip-2' }],
            })
        );
        expect(decoded?.clips[0]?.fadeOutStartGain).toBe(0.5);
        expect(Object.hasOwn(decoded?.clips[1] ?? {}, 'fadeOutStartGain')).toBe(false);
    });

    it('changes track freeze source signature only when partial fade endpoints are present', () => {
        const base = makeAudioClip({ fadeOutBeats: 2 });
        const partial = makeAudioClip({ fadeOutBeats: 2, fadeOutStartGain: 0.5 });
        const sigBase = createTrackFreezeSourceSignature(
            { clips: [base], devices: [] },
            resolveNativeBacteriaModAssignments
        );
        const sigPartial = createTrackFreezeSourceSignature(
            { clips: [partial], devices: [] },
            resolveNativeBacteriaModAssignments
        );
        expect(sigPartial).not.toBe(sigBase);
        expect(sigBase).not.toContain(':pf=');
    });

    it('stripCutEdgeMicroFades drops dangling partial fade keys when fade length is zero and keeps active ones', () => {
        const dangling = makeAudioClip({
            fadeInBeats: 0,
            fadeInStartGain: 0.2,
            fadeInEndGain: 0.8,
            fadeOutBeats: 0,
            fadeOutStartGain: 0.7,
            fadeOutEndGain: 0.3,
        });
        const strippedBoth = stripCutEdgeMicroFades(dangling, { start: true, end: true });
        expect(Object.hasOwn(strippedBoth, 'fadeInStartGain')).toBe(false);
        expect(Object.hasOwn(strippedBoth, 'fadeInEndGain')).toBe(false);
        expect(Object.hasOwn(strippedBoth, 'fadeOutStartGain')).toBe(false);
        expect(Object.hasOwn(strippedBoth, 'fadeOutEndGain')).toBe(false);

        const active = makeAudioClip({
            fadeInBeats: 2,
            fadeInEndGain: 0.5,
            fadeOutBeats: 2,
            fadeOutStartGain: 0.5,
        });
        const kept = stripCutEdgeMicroFades(active, { start: true, end: true });
        expect(kept.fadeInEndGain).toBe(0.5);
        expect(kept.fadeOutStartGain).toBe(0.5);
    });
});
