import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { UNKNOWN_FROZEN_TAIL_SECONDS } from '#/utils/frozenBufferTail';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { updateTrack } from '../../../repositories/track/updateTrack';
import { trackStore } from '../../../stores/trackStore';
import { flattenTrack } from '../flattenTrack';

const mocks = vi.hoisted(() => ({
    resolveEligibleClipWriteTarget: vi.fn(),
}));

vi.mock('../../../repositories/track/updateTrack', () => ({
    updateTrack: vi.fn(),
}));

vi.mock('../../../stores/resolveEligibleClipWriteTarget', () => ({
    resolveEligibleClipWriteTarget: mocks.resolveEligibleClipWriteTarget,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

function makeAudioBuffer(samples: number[], sampleRate = 48000): AudioBuffer {
    const channel = Float32Array.from(samples);
    return {
        sampleRate,
        length: channel.length,
        duration: channel.length / sampleRate,
        numberOfChannels: 1,
        getChannelData: () => channel,
    } as unknown as AudioBuffer;
}

describe('flattenTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'eligible', trackId: 't1' });
        trackStore.set({ tracks: [], selectedTrackId: null });
        audioBufferCache.clear();
    });

    afterEach(() => {
        audioBufferCache.clear();
    });

    it('does nothing if store state is missing', () => {
        trackStore.set(null);
        flattenTrack('t1');
        expect(updateTrack).not.toHaveBeenCalled();
    });

    it('does nothing if track is not found', () => {
        trackStore.set({ tracks: [], selectedTrackId: null });
        flattenTrack('t1');
        expect(updateTrack).not.toHaveBeenCalled();
    });

    it('does nothing if track is not frozen', () => {
        trackStore.set({
            tracks: [{ id: 't1', freezeState: { status: 'unfrozen' }, clips: [] } as any],
            selectedTrackId: null,
        });
        flattenTrack('t1');
        expect(updateTrack).not.toHaveBeenCalled();
    });

    it('does nothing if track lacks frozenBufferId', () => {
        trackStore.set({
            tracks: [{ id: 't1', freezeState: { status: 'frozen', frozenBufferId: undefined }, clips: [] } as any],
            selectedTrackId: null,
        });
        flattenTrack('t1');
        expect(updateTrack).not.toHaveBeenCalled();
    });

    it('flattens the track, computing start and end beats from existing clips', () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    name: 'Synth',
                    color: '#ff0000',
                    clips: [
                        { startBeat: 4, endBeat: 8 },
                        { startBeat: 2, endBeat: 6 },
                    ],
                    freezeState: {
                        status: 'frozen',
                        frozenBufferId: 'buf-123',
                        renderSettings: { tailLengthSeconds: 2 }, // 4 beats at 120 BPM
                    },
                } as any,
            ],
            selectedTrackId: null,
        });

        const didWrite = flattenTrack('t1');

        expect(didWrite).toBe(true);
        expect(updateTrack).toHaveBeenCalledWith('t1', expect.any(Function));

        // Execute the updater function passed to updateTrack
        const updateCall = vi.mocked(updateTrack).mock.calls[0];
        if (!updateCall) {
            throw new Error('expected updateTrack to have been called');
        }
        const track = trackStore.value!.tracks[0];
        if (!track) {
            throw new Error('expected track in store');
        }
        const updatedTrack = updateCall[1](track);

        expect(updatedTrack.kind).toBe('audio');
        expect(updatedTrack.devices).toEqual([]);
        expect(updatedTrack.frozen).toBe(false);
        expect(updatedTrack.frozenBufferId).toBeUndefined();
        expect(updatedTrack.freezeState.status).toBe('unfrozen');
        expect(updatedTrack.activeAlternativeId).toMatch(/^alt-flatten-/);
        expect(updatedTrack.alternatives).toEqual([
            expect.objectContaining({
                id: updatedTrack.activeAlternativeId,
                name: 'Flattened',
                clips: updatedTrack.clips,
            }),
        ]);
        expect(updatedTrack.clips).toHaveLength(1);

        const clip = updatedTrack.clips[0];
        if (!clip) {
            throw new Error('expected flattened clip');
        }
        expect(clip.startBeat).toBe(2);
        expect(clip.endBeat).toBe(12); // 8 (clip end) + 2s * (120 BPM / 60) = 8 + 4 beats
        expect(clip.type).toBe('audio');
        expect(clip.audioBufferId).toBe('buf-123');
        expect(clip.name).toBe('Synth (Flattened)');
        expect(clip.color).toBe('#ff0000');
    });

    it('uses defaults 0 and 1 if track has no clips', () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    name: 'Synth',
                    color: '#ff0000',
                    clips: [],
                    freezeState: {
                        status: 'frozen',
                        frozenBufferId: 'buf-123',
                        renderSettings: { tailLengthSeconds: 2 }, // 4 beats at 120 BPM
                    },
                } as any,
            ],
            selectedTrackId: null,
        });

        flattenTrack('t1');
        const updateCall = vi.mocked(updateTrack).mock.calls[0];
        if (!updateCall) {
            throw new Error('expected updateTrack to have been called');
        }
        const track = trackStore.value!.tracks[0];
        if (!track) {
            throw new Error('expected track in store');
        }
        const updatedTrack = updateCall[1](track);

        const clip = updatedTrack.clips[0];
        if (!clip) {
            throw new Error('expected flattened clip');
        }
        expect(clip.startBeat).toBe(0);
        expect(clip.endBeat).toBe(5); // 1 (default end) + 2s * (120 BPM / 60) = 1 + 4 beats
    });

    it('reserves the unknown-tail floor when the freeze state has no render settings', () => {
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    name: 'Synth',
                    color: '#ff0000',
                    clips: [
                        { startBeat: 2, endBeat: 6 },
                        // A clip whose startBeat is not a new minimum exercises the
                        // "no new min" branch, and whose endBeat is not a new max
                        // exercises the "no new max" branch.
                        { startBeat: 4, endBeat: 5 },
                    ],
                    freezeState: {
                        status: 'frozen',
                        frozenBufferId: 'buf-123',
                    },
                } as any,
            ],
            selectedTrackId: null,
        });

        flattenTrack('t1');
        const updateCall = vi.mocked(updateTrack).mock.calls[0];
        if (!updateCall) {
            throw new Error('expected updateTrack to have been called');
        }
        const track = trackStore.value!.tracks[0];
        if (!track) {
            throw new Error('expected track in store');
        }
        const updatedTrack = updateCall[1](track);
        const clip = updatedTrack.clips[0];
        if (!clip) {
            throw new Error('expected flattened clip');
        }
        // No renderSettings means the baked tail is UNKNOWN, not zero. Flatten
        // bakes this clip permanently into the timeline, so treating unknown as
        // zero discards whatever the buffer decays past beat 6 from the project
        // itself — not just from one export. Reserve the unknown-tail floor:
        // 24 s at 120 BPM is 48 beats.
        expect(clip.startBeat).toBe(2);
        expect(clip.endBeat).toBe(6 + UNKNOWN_FROZEN_TAIL_SECONDS * 2);
    });

    it('rejects an ineligible destination before transport reads, UUID allocation, or replacement', () => {
        mocks.resolveEligibleClipWriteTarget.mockReturnValue({ status: 'ineligible' });
        trackStore.set({
            tracks: [
                {
                    id: 't1',
                    name: 'VCA',
                    kind: 'vca',
                    clips: [],
                    freezeState: { status: 'frozen', frozenBufferId: 'buf-123' },
                } as never,
            ],
            selectedTrackId: null,
        });
        const randomUuid = vi.spyOn(crypto, 'randomUUID');

        const didWrite = flattenTrack('t1');

        expect(didWrite).toBe(false);
        expect(randomUuid).not.toHaveBeenCalled();
        expect(updateTrack).not.toHaveBeenCalled();
    });

    describe('printed latency compensation', () => {
        function flattenFirstTrack() {
            const didWrite = flattenTrack('t1');
            expect(didWrite).toBe(true);
            const updateCall = vi.mocked(updateTrack).mock.calls[0];
            if (!updateCall) {
                throw new Error('expected updateTrack to have been called');
            }
            const updatedTrack = updateCall[1](trackStore.value!.tracks[0]!);
            const clip = updatedTrack.clips[0];
            if (!clip) {
                throw new Error('expected flattened clip');
            }
            return { updatedTrack, clip };
        }

        it('uses recorded printedLatencySeconds 0.006 with tailLengthSeconds 0.006 without extending endBeat', () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Synth',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-123',
                            renderSettings: {
                                sampleRate: 48000,
                                bitDepth: 32,
                                channelCount: 2,
                                tailLengthSeconds: 0.006,
                                printedLatencySeconds: 0.006,
                            },
                        },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const { clip } = flattenFirstTrack();
            expect(clip.audioOffsetSeconds).toBeCloseTo(0.006, 10);
            expect(clip.endBeat).toBeCloseTo(6, 10);
        });

        it('subtracts recorded printedLatencySeconds from tailLengthSeconds when a reverb tail is also present', () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Synth',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-123',
                            renderSettings: {
                                sampleRate: 48000,
                                bitDepth: 32,
                                channelCount: 2,
                                tailLengthSeconds: 2.006,
                                printedLatencySeconds: 0.006,
                            },
                        },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const { clip } = flattenFirstTrack();
            expect(clip.audioOffsetSeconds).toBeCloseTo(0.006, 10);
            expect(clip.endBeat).toBeCloseTo(10, 10); // 6 + 2s * (120 BPM / 60)
        });

        it('trusts recorded printedLatencySeconds 0 even when another track carries latency', () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Dry',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-123',
                            renderSettings: {
                                sampleRate: 48000,
                                bitDepth: 32,
                                channelCount: 2,
                                tailLengthSeconds: 1,
                                printedLatencySeconds: 0,
                            },
                        },
                    } as any,
                    {
                        id: 't2',
                        name: 'Latent',
                        kind: 'audio',
                        color: '#00ff00',
                        clips: [],
                        devices: [
                            {
                                id: 'comp-2',
                                name: 'Comp',
                                type: 'builtin-compressor',
                                bypassed: false,
                                parameterValues: {},
                            },
                        ],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: { status: 'unfrozen' },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const { clip } = flattenFirstTrack();
            expect(Object.hasOwn(clip, 'audioOffsetSeconds')).toBe(false);
            expect(clip.endBeat).toBeCloseTo(8, 10); // 6 + 1s * 2 beats/s
        });

        it('compensates printed latency on an older freeze with builtin-compressor', () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Vox',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [
                            {
                                id: 'comp-1',
                                name: 'Comp',
                                type: 'builtin-compressor',
                                bypassed: false,
                                parameterValues: {},
                            },
                        ],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-123',
                            renderSettings: {
                                sampleRate: 48000,
                                bitDepth: 32,
                                channelCount: 2,
                                tailLengthSeconds: 0.006,
                            },
                        },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const { clip } = flattenFirstTrack();
            expect(clip.audioOffsetSeconds).toBeCloseTo(0.006, 10);
            expect(clip.endBeat).toBeCloseTo(6, 10);
        });

        it('omits audioOffsetSeconds on an older freeze whose builtin-compressor is bypassed', () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Vox',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [
                            {
                                id: 'comp-1',
                                name: 'Comp',
                                type: 'builtin-compressor',
                                bypassed: true,
                                parameterValues: {},
                            },
                        ],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-123',
                            renderSettings: {
                                sampleRate: 48000,
                                bitDepth: 32,
                                channelCount: 2,
                                tailLengthSeconds: 1,
                            },
                        },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const { clip } = flattenFirstTrack();
            expect(Object.hasOwn(clip, 'audioOffsetSeconds')).toBe(false);
            expect(clip.endBeat).toBeCloseTo(8, 10);
        });

        it('compensates session-depth latency on an older multi-track freeze without renderSettings', () => {
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Dry',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-123',
                        },
                    } as any,
                    {
                        id: 't2',
                        name: 'Deep',
                        kind: 'audio',
                        color: '#00ff00',
                        clips: [],
                        devices: [
                            {
                                id: 'comp-a',
                                name: 'Comp A',
                                type: 'builtin-compressor',
                                bypassed: false,
                                parameterValues: {},
                            },
                            {
                                id: 'comp-b',
                                name: 'Comp B',
                                type: 'builtin-compressor',
                                bypassed: false,
                                parameterValues: {},
                            },
                        ],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: { status: 'unfrozen' },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const { clip } = flattenFirstTrack();
            expect(clip.audioOffsetSeconds).toBeCloseTo(0.012, 10);
            expect(clip.endBeat).toBeCloseTo(6 + UNKNOWN_FROZEN_TAIL_SECONDS * 2, 10);
        });

        it('refuses to flatten when printedLatencySeconds reaches or exceeds frozen buffer duration', () => {
            // 200 samples at 48 kHz = ~0.00417 s < 0.006 s printed latency.
            const shortBuffer = makeAudioBuffer([0, 0.5, ...Array.from<number>({ length: 198 }, () => 0.1)], 48000);
            audioBufferCache.set('buf-short', shortBuffer);
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Short',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-short',
                            renderSettings: {
                                sampleRate: 48000,
                                bitDepth: 32,
                                channelCount: 1,
                                tailLengthSeconds: 0.006,
                                printedLatencySeconds: 0.006,
                            },
                        },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const didWrite = flattenTrack('t1');
            expect(didWrite).toBe(false);
            expect(updateTrack).not.toHaveBeenCalled();
            expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Short'), 'error');
        });

        it('quantizes older-freeze fallback latency to whole frames at 44.1 kHz', () => {
            const sampleRate = 44100;
            const quantizedLatency = 265 / sampleRate;
            // Non-silent buffer longer than the quantized latency, with a silent right edge.
            const buffer = makeAudioBuffer([0, 0.5, ...Array.from<number>({ length: 1000 }, () => 0)], sampleRate);
            audioBufferCache.set('buf-44k', buffer);
            trackStore.set({
                tracks: [
                    {
                        id: 't1',
                        name: 'Vox 44k',
                        kind: 'audio',
                        color: '#ff0000',
                        clips: [{ startBeat: 2, endBeat: 6 }],
                        devices: [
                            {
                                id: 'comp-1',
                                name: 'Comp',
                                type: 'builtin-compressor',
                                bypassed: false,
                                parameterValues: {},
                            },
                        ],
                        sends: [],
                        midiFx: [],
                        outputId: 'master',
                        freezeState: {
                            status: 'frozen',
                            frozenBufferId: 'buf-44k',
                            renderSettings: {
                                sampleRate,
                                bitDepth: 32,
                                channelCount: 1,
                                tailLengthSeconds: quantizedLatency,
                            },
                        },
                    } as any,
                ],
                selectedTrackId: null,
            });

            const { clip } = flattenFirstTrack();
            expect(clip.audioOffsetSeconds).toBe(quantizedLatency);
            expect(clip.endBeat).toBe(6);
            expect(clip.skipMicroFadeOut).toBe(true);
        });
    });
});
