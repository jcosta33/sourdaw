import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { playheadClockRef } from '../../../stores/playheadClockRef';
import { type TempoChange, tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { advanceSchedulerDiscontinuityEpoch } from '../advanceSchedulerDiscontinuityEpoch';
import { prepareTempoSyncedPreview } from '../prepareTempoSyncedPreview';
import { schedulerSession } from '../schedulerSession';

const authority = vi.hoisted(() => ({
    status: vi.fn(),
    position: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    getCachedAudioBuffer: vi.fn(() => null),
    getCompensationDelay: vi.fn(() => 0),
    readNativeEngineStatus: authority.status,
    readNativeEnginePlayheadSeconds: authority.position,
}));

const sampleRate = 48_000;
const offset = 3 / sampleRate;
const clock = {
    bufferDuration: 8,
    sampleRate,
    currentTime: 10.1 + offset,
    stop: () => undefined,
};

function publishAnchor(changes: TempoChange[]): void {
    tempoMapStore.set({ changes });
    const state = transportStore.value!;
    schedulerSession.browserPreviewClock = {
        relocationEpoch: schedulerSession.previewRelocationEpoch,
        loop: state.isLooping ? { start: state.loopStart, end: state.loopEnd } : null,
        tempo: 100,
        tempoChanges: tempoMapStore.value!.changes,
    };
}

function requireSchedule() {
    const schedule = prepareTempoSyncedPreview(120, vi.fn());
    if (!schedule) {
        throw new Error('Expected the rolling transport to admit the audition');
    }
    return schedule;
}

describe('prepareTempoSyncedPreview', () => {
    let dispose: (() => void) | undefined;

    beforeEach(() => {
        authority.status.mockReturnValue({ audibleCarrier: false, diagnostics: null });
        authority.position.mockReturnValue(null);
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 100 });
        timeSignatureMapStore.set({ changes: [] });
        playheadClockRef.generation = schedulerSession.generation;
        playheadClockRef.beat = 1.5;
        playheadClockRef.audioTimeSeconds = 10 + offset;
        playheadClockRef.pendingLoopSeam = null;
        playheadClockRef.hold = null;
        publishAnchor([]);
    });

    afterEach(() => {
        dispose?.();
        dispose = undefined;
        schedulerSession.browserPreviewClock = null;
    });

    it('starts at the scheduler downbeat and carries the source offset across a non-quantum step', () => {
        publishAnchor([
            { id: 'first', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 7.25, tempo: 120, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 552_003 / sampleRate, endTime: 645_603 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
            { startTime: 645_603 / sampleRate, endTime: 951_603 / sampleRate, sourceOffset: 1.625, playbackRate: 1 },
        ]);
    });

    it.each([
        { beat: 1.5, frame: 552_003 },
        { beat: 4.5, frame: 552_003 },
        { beat: 7.5, frame: 552_003 },
    ])('launches at the next mixed-meter bar from $beat', ({ beat, frame }) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 10,
        });
        timeSignatureMapStore.set({ changes: [{ id: 'meter', beat: 4, numerator: 3, denominator: 4 }] });
        playheadClockRef.beat = beat;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            {
                startTime: frame / sampleRate,
                endTime: (frame + 460_800) / sampleRate,
                sourceOffset: 0,
                playbackRate: 5 / 6,
            },
        ]);
    });

    it.each([
        { beat: 5, startFrame: 537_603 },
        { beat: 8, startFrame: 595_203 },
    ])('launches on the physical bar after two meter changes from $beat', ({ beat, startFrame }) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 12,
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'first', beat: 4, numerator: 3, denominator: 4 },
                { id: 'second', beat: 7, numerator: 5, denominator: 4 },
            ],
        });
        playheadClockRef.beat = beat;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            {
                startTime: startFrame / sampleRate,
                endTime: (startFrame + 460_800) / sampleRate,
                sourceOffset: 0,
                playbackRate: 5 / 6,
            },
        ]);
    });

    it.each([1.5, 4.5, 7.5])('launches at the next shortened-cycle physical bar from %s', (beat) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 9,
        });
        timeSignatureMapStore.set({ changes: [{ id: 'shortened', beat: 3, numerator: 3, denominator: 4 }] });
        playheadClockRef.beat = beat;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            {
                startTime: 523_203 / sampleRate,
                endTime: 984_003 / sampleRate,
                sourceOffset: 0,
                playbackRate: 5 / 6,
            },
        ]);
    });

    it.each([
        {
            markers: [
                { id: 'change', beat: 3, numerator: 3, denominator: 4 },
                { id: 'owner', beat: 3, numerator: 4, denominator: 4 },
            ],
            accepted: false,
        },
        {
            markers: [
                { id: 'unchanged', beat: 3, numerator: 4, denominator: 4 },
                { id: 'owner', beat: 3, numerator: 3, denominator: 4 },
            ],
            accepted: true,
        },
        { markers: [{ id: 'change', beat: 3, numerator: 4, denominator: 8 }], accepted: true },
    ])('uses the final same-beat meter owner for cycle admission', ({ markers, accepted }) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 9,
        });
        timeSignatureMapStore.set({ changes: markers });
        publishAnchor([]);
        const unavailable = vi.fn();
        const programme = prepareTempoSyncedPreview(120, unavailable)?.(clock);
        dispose = programme?.dispose;
        expect(Boolean(programme)).toBe(accepted);
        expect(unavailable.mock.calls).toEqual(accepted ? [] : [['looping']]);
    });

    it('waits for the first physical bar after an off-grid wrap in a shortened cycle', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 9,
        });
        timeSignatureMapStore.set({ changes: [{ id: 'shortened', beat: 3, numerator: 3, denominator: 4 }] });
        playheadClockRef.beat = 7.5;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(580_803 / sampleRate);
    });

    it('refuses an unchanged marker off the new grid in a stepped cycle', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 10,
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'a', beat: 4, numerator: 3, denominator: 4 },
                { id: 'b', beat: 8, numerator: 3, denominator: 4 },
            ],
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 6, tempo: 120, curve: 'instant' },
        ]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledWith('looping');
    });

    it.each([
        {
            beat: 1.5,
            start: 517_443,
            lengths: [69_120, 57_600, 57_600, 92_160, 57_600, 28_800],
            offsets: [0, 1.5, 3, 4, 6, 7.5],
            tempos: [125, 150, 100, 125, 150, 100],
            extent: 362_880,
        },
        {
            beat: 4.5,
            start: 514_563,
            lengths: [57_600, 57_600, 92_160, 57_600, 57_600, 46_080],
            offsets: [0, 1.5, 2.5, 4.5, 6, 7],
            tempos: [150, 100, 125, 150, 100, 125],
            extent: 368_640,
        },
        {
            beat: 7.5,
            start: 508_803,
            lengths: [57_600, 92_160, 57_600, 57_600, 92_160, 19_200],
            offsets: [0, 1, 3, 4.5, 5.5, 7.5],
            tempos: [100, 125, 150, 100, 125, 150],
            extent: 376_320,
        },
    ])(
        'launches at the next shortened physical bar across tempo steps from $beat',
        ({ beat, start, lengths, offsets, tempos, extent }) => {
            transportStore.set({
                ...defaultTransportState,
                isPlaying: true,
                tempo: 100,
                isLooping: true,
                loopStart: 0,
                loopEnd: 9,
            });
            timeSignatureMapStore.set({ changes: [{ id: 'cut', beat: 3, numerator: 3, denominator: 4 }] });
            playheadClockRef.beat = beat;
            publishAnchor([
                { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
                { id: 'first', beat: 2, tempo: 125, curve: 'instant' },
                { id: 'second', beat: 6, tempo: 150, curve: 'instant' },
                { id: 'excluded', beat: 9, tempo: 160, curve: 'instant' },
            ]);
            const programme = requireSchedule()(clock);
            dispose = programme?.dispose;
            expect(programme?.segments).toHaveLength(lengths.length);
            let edge = start;
            for (const [index, segment] of programme!.segments.entries()) {
                expect(segment.startTime).toBe(edge / sampleRate);
                edge += lengths[index]!;
                expect(segment.endTime).toBe(edge / sampleRate);
                expect(segment.sourceOffset).toBe(offsets[index]);
                expect(segment.playbackRate).toBe(tempos[index]! / 120);
            }
            expect(
                Math.round((programme!.segments.at(-1)!.endTime - programme!.segments[0].startTime) * sampleRate)
            ).toBe(extent);
        }
    );

    it('admits a genuine cut after an aligned meter marker with stepped tempo', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 10,
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'aligned', beat: 4, numerator: 3, denominator: 4 },
                { id: 'cut', beat: 8, numerator: 2, denominator: 4 },
            ],
        });
        playheadClockRef.beat = 7.5;
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 6, tempo: 120, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(492_003 / sampleRate);
    });

    it.each([
        {
            anchor: 5,
            startFrame: 526_083,
            lengths: [57_600, 57_600, 115_200, 57_600, 57_600, 23_040],
            offsets: [0, 1.5, 2.5, 5, 6.5, 7.5],
            tempos: [150, 100, 125, 150, 100, 125],
        },
        {
            anchor: 8,
            startFrame: 518_403,
            lengths: [57_600, 115_200, 57_600, 57_600, 92_160],
            offsets: [0, 1, 3.5, 5, 6],
            tempos: [100, 125, 150, 100, 125],
        },
    ])(
        'continues mixed-meter stepped tempo from anchor $anchor across wraps',
        ({ anchor, startFrame, lengths, offsets, tempos }) => {
            transportStore.set({
                ...defaultTransportState,
                isPlaying: true,
                tempo: 100,
                isLooping: true,
                loopStart: 0,
                loopEnd: 10,
            });
            timeSignatureMapStore.set({ changes: [{ id: 'meter', beat: 4, numerator: 3, denominator: 4 }] });
            playheadClockRef.beat = anchor;
            publishAnchor([
                { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
                { id: 'first', beat: 2, tempo: 125, curve: 'instant' },
                { id: 'second', beat: 7, tempo: 150, curve: 'instant' },
                { id: 'excluded', beat: 10, tempo: 160, curve: 'instant' },
            ]);
            const programme = requireSchedule()(clock);
            dispose = programme?.dispose;
            expect(programme?.segments).toHaveLength(lengths.length);
            let edge = startFrame;
            for (const [index, segment] of programme!.segments.entries()) {
                expect(segment.startTime).toBe(edge / sampleRate);
                edge += lengths[index]!;
                expect(segment.endTime).toBe(edge / sampleRate);
                expect(segment.sourceOffset).toBe(offsets[index]);
                expect(segment.playbackRate).toBe(tempos[index]! / 120);
            }
        }
    );

    it.each([
        { beat: 5, extent: 345_600 },
        { beat: 8, extent: 372_480 },
    ])('keeps source time across two meter and tempo changes from $beat', ({ beat, extent }) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 12,
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'first', beat: 4, numerator: 3, denominator: 4 },
                { id: 'second', beat: 7, numerator: 5, denominator: 4 },
            ],
        });
        playheadClockRef.beat = beat;
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'first', beat: 2, tempo: 125, curve: 'instant' },
            { id: 'second', beat: 7, tempo: 150, curve: 'instant' },
            { id: 'excluded', beat: 12, tempo: 180, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        const segments = programme!.segments;
        expect(Math.round((segments.at(-1)!.endTime - segments[0].startTime) * sampleRate)).toBe(extent);
        for (let i = 1; i < segments.length; i++) {
            const previous = segments[i - 1]!;
            expect(segments[i]!.startTime).toBe(previous.endTime);
            expect(segments[i]!.sourceOffset).toBeCloseTo(
                previous.sourceOffset + (previous.endTime - previous.startTime) * previous.playbackRate,
                8
            );
        }
    });

    it('uses the last marker at one beat as the governing meter', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 10,
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'first', beat: 4, numerator: 2, denominator: 4 },
                { id: 'last', beat: 4, numerator: 3, denominator: 4 },
            ],
        });
        playheadClockRef.beat = 4.5;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(552_003 / sampleRate);
    });

    it('accepts an unchanged marker on the incoming meter grid', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 10,
        });
        timeSignatureMapStore.set({
            changes: [
                { id: 'a', beat: 4, numerator: 3, denominator: 4 },
                { id: 'b', beat: 7, numerator: 3, denominator: 4 },
            ],
        });
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toHaveLength(1);
    });

    it('continues one source through a loop tempo step and wraps without taking the end marker', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 4, tempo: 125, curve: 'instant' },
            { id: 'excluded', beat: 8, tempo: 160, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            {
                startTime: 552_003 / sampleRate,
                endTime: 644_163 / sampleRate,
                sourceOffset: 0,
                playbackRate: 125 / 120,
            },
            {
                startTime: 644_163 / sampleRate,
                endTime: 759_363 / sampleRate,
                sourceOffset: 2,
                playbackRate: 100 / 120,
            },
            {
                startTime: 759_363 / sampleRate,
                endTime: 851_523 / sampleRate,
                sourceOffset: 4,
                playbackRate: 125 / 120,
            },
            {
                startTime: 851_523 / sampleRate,
                endTime: 966_723 / sampleRate,
                sourceOffset: 6,
                playbackRate: 100 / 120,
            },
        ]);
    });

    it('continues the source through two tempo steps and the excluded loop end', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        playheadClockRef.beat = 5;
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'first', beat: 2, tempo: 125, curve: 'instant' },
            { id: 'second', beat: 6, tempo: 150, curve: 'instant' },
            { id: 'excluded', beat: 8, tempo: 160, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments.map(({ playbackRate }) => playbackRate)).toEqual(
            [100, 125, 150, 100, 125, 150].map((tempo) => tempo / 120)
        );
        expect(programme?.segments.map(({ sourceOffset }) => sourceOffset)).toEqual([0, 1, 3, 4, 5, 7]);
        expect(
            programme?.segments.map(({ startTime, endTime }) => Math.round((endTime - startTime) * sampleRate))
        ).toEqual([57_600, 92_160, 38_400, 57_600, 92_160, 38_400]);
    });

    it('preserves a partial launch across multiple steps and redundant markers', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            ...Array.from({ length: 4100 }, (_, index) => ({
                id: String(index),
                beat: 2 + index / 10000,
                tempo: 125,
                curve: 'instant' as const,
            })),
            { id: 'second', beat: 6, tempo: 150, curve: 'instant' },
            { id: 'excluded', beat: 8, tempo: 160, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments.map(({ playbackRate }) => playbackRate)).toEqual(
            [125, 150, 100, 125, 150, 100, 125].map((tempo) => tempo / 120)
        );
        expect(programme?.segments.map(({ sourceOffset }) => sourceOffset)).toEqual([0, 1, 2, 3, 5, 6, 7]);
    });

    it('keeps both fractional passes when the final floating-point remainder cannot advance', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 4,
            loopEnd: 4 + 1 / 3,
        });
        playheadClockRef.beat = 3.5;
        publishAnchor([
            { id: 'start', beat: 4, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 4 + 1 / 6, tempo: 125, curve: 'instant' },
        ]);
        const programme = requireSchedule()({ ...clock, bufferDuration: 16_000 / sampleRate });
        dispose = programme?.dispose;
        expect(programme?.segments).toHaveLength(4);
        expect(programme?.segments.map((segment) => segment.sourceOffset)).toEqual(
            [0, 1 / 6 / 2, 1 / 3 / 2, 1 / 2 / 2].map((value) => expect.closeTo(value, 10))
        );
        for (let index = 1; index < programme!.segments.length; index++) {
            expect(programme!.segments[index]!.startTime).toBe(programme!.segments[index - 1]!.endTime);
        }
    });

    it('refuses a stepped loop whose eager source expansion exceeds the preview limit', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 0.001,
        });
        playheadClockRef.beat = 0;
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 0.0005, tempo: 125, curve: 'instant' },
        ]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it('counts every tempo span against the expansion ceiling', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 0.003,
        });
        playheadClockRef.beat = 0;
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'first', beat: 0.001, tempo: 125, curve: 'instant' },
            { id: 'second', beat: 0.002, tempo: 150, curve: 'instant' },
        ]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.({ ...clock, bufferDuration: 2.1 })).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it('launches after the step at the next loop start and continues across both rates', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        playheadClockRef.beat = 5;
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 4, tempo: 125, curve: 'instant' },
            { id: 'end', beat: 8, tempo: 160, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments.map(({ sourceOffset, playbackRate }) => ({ sourceOffset, playbackRate }))).toEqual([
            { sourceOffset: 0, playbackRate: 100 / 120 },
            { sourceOffset: 2, playbackRate: 125 / 120 },
            { sourceOffset: 4, playbackRate: 100 / 120 },
            { sourceOffset: 6, playbackRate: 125 / 120 },
        ]);
        expect(programme!.segments[0].startTime).toBe(549_123 / sampleRate);
        expect(programme!.segments[3]!.endTime - programme!.segments[0].startTime).toBeCloseTo(
            414_720 / sampleRate,
            10
        );
    });

    it('keeps a matching run-up into the stepped cycle', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 6,
            loopEnd: 12,
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 8, tempo: 125, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments[0]).toEqual({
            startTime: 552_003 / sampleRate,
            endTime: 667_203 / sampleRate,
            sourceOffset: 0,
            playbackRate: 100 / 120,
        });
        expect(programme?.segments[1]?.sourceOffset).toBe(2);
    });

    it('refuses an interpolated ramp within a cycle', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([
            { id: 'ramp', beat: 0, tempo: 100, curve: 'linear' },
            { id: 'target', beat: 4, tempo: 125, curve: 'instant' },
        ]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it('cancels an armed stepped preview on a loop edit', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 4, tempo: 125, curve: 'instant' },
        ]);
        const stop = vi.fn();
        const unavailable = vi.fn();
        const programme = prepareTempoSyncedPreview(120, unavailable)?.({ ...clock, stop });
        dispose = programme?.dispose;
        expect(programme?.segments).toHaveLength(4);
        transportStore.set({ ...transportStore.value!, loopEnd: 7 });
        expect(stop).toHaveBeenCalledOnce();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('timing-changed');
    });

    it('coalesces same-tempo markers around one actual step', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'same-before', beat: 2, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 4, tempo: 125, curve: 'instant' },
            { id: 'same-after', beat: 6, tempo: 125, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toHaveLength(4);
        expect(programme?.segments.map((segment) => segment.sourceOffset)).toEqual([0, 2, 4, 6]);
    });

    it('refuses a step whose second rate is outside the source range', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 4, tempo: 999, curve: 'instant' },
        ]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(1, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('source-tempo');
    });

    it('chooses a bar after decode and honors a meter change that cuts an earlier bar', () => {
        timeSignatureMapStore.set({ changes: [{ id: 'seven', beat: 2.5, numerator: 7, denominator: 8 }] });
        const schedule = requireSchedule();
        // By the time the buffer arrives, the shortened bar has already gone by.
        const programme = schedule({ ...clock, currentTime: 10.7 });
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 609_603 / sampleRate, endTime: 1_070_403 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
        ]);
    });

    it('refuses a tempo ramp starting on the launch bar', () => {
        publishAnchor([
            { id: 'first', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'ramp', beat: 4, tempo: 100, curve: 'linear' },
            { id: 'target', beat: 8, tempo: 140, curve: 'instant' },
        ]);
        const onUnavailable = vi.fn();
        const schedule = prepareTempoSyncedPreview(120, onUnavailable);
        expect(schedule).toBeTypeOf('function');
        expect(schedule?.(clock)).toBeNull();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('ramp');
    });

    it('refuses a native-authoritative roll even before its cursor feed is ready', () => {
        authority.status.mockReturnValue({ audibleCarrier: true, diagnostics: null });
        const onUnavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, onUnavailable)).toBeNull();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('native-output');
    });

    it.each([
        { beat: 1.5, expectedFrame: 552_003 },
        { beat: 4.5, expectedFrame: 638_403 },
    ])('launches at the earliest reachable physical bar in an off-bar loop from $beat', ({ beat, expectedFrame }) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 7,
        });
        playheadClockRef.beat = beat;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            {
                startTime: expectedFrame / sampleRate,
                endTime: (expectedFrame + 460_800) / sampleRate,
                sourceOffset: 0,
                playbackRate: 5 / 6,
            },
        ]);
    });

    it.each([-0.25, 0.25])('admits a physical bar that rounds to the lead frame at offset %s', (offsetFrames) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 7,
        });
        playheadClockRef.beat = 1.5;
        playheadClockRef.audioTimeSeconds = (480_003 + offsetFrames) / sampleRate;
        publishAnchor([]);
        const programme = requireSchedule()({ ...clock, currentTime: 547_203 / sampleRate });
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(552_003 / sampleRate);
    });

    it('advances to the next bar when grid tolerance admits a bar that rounds before the lead frame', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 11,
        });
        playheadClockRef.beat = 1.5;
        playheadClockRef.audioTimeSeconds = (480_003 - 0.50001) / sampleRate;
        publishAnchor([]);
        const programme = requireSchedule()({ ...clock, currentTime: 547_203 / sampleRate });
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(667_202 / sampleRate);
    });

    it('moves a missed off-bar loop downbeat to the next pass, not the wrap', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 7,
        });
        publishAnchor([]);
        const programme = requireSchedule()({ ...clock, currentTime: 547_204 / sampleRate });
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(724_803 / sampleRate);
    });

    it('uses a committed off-bar seam to schedule the next physical bar', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 7,
        });
        playheadClockRef.beat = 6.5;
        publishAnchor([]);
        playheadClockRef.pendingLoopSeam = {
            generation: schedulerSession.generation,
            anchorBeat: 6.5,
            anchorAudioTimeSeconds: 10 + offset,
            tempo: 100,
            tempoMapChanges: [],
            audioTimeSeconds: 10.3 + 4 / sampleRate,
            loopStart: 1,
            loopEnd: 7,
            passIndex: 1,
        };
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(580_804 / sampleRate);
    });

    it('excludes a physical bar exactly at the loop end', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 4,
        });
        publishAnchor([]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it('refuses an off-bar loop containing no physical bar', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 1,
            loopEnd: 3,
        });
        publishAnchor([]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it('launches on the next physical bar inside an engaged loop', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 552_003 / sampleRate, endTime: 1_012_803 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
        ]);
    });

    it('launches on the next pass after the outgoing final bar', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        playheadClockRef.beat = 7.9;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 598_083 / sampleRate, endTime: 1_058_883 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
        ]);
    });

    it('keeps a queued preview across natural wraps and cancels a real relocation', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([]);
        const stop = vi.fn();
        const schedule = requireSchedule();
        advanceSchedulerDiscontinuityEpoch(true);
        const programme = schedule({ ...clock, stop });
        dispose = programme?.dispose;
        expect(programme?.segments).toHaveLength(1);
        advanceSchedulerDiscontinuityEpoch(true);
        expect(stop).not.toHaveBeenCalled();
        advanceSchedulerDiscontinuityEpoch();
        expect(stop).toHaveBeenCalledOnce();
    });

    it('refuses a changed cycle until its new clock is committed', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)).toBeNull();
        expect(unavailable).toHaveBeenCalledWith('clock');
        publishAnchor([]);
        expect(prepareTempoSyncedPreview(120, unavailable)).toBeTypeOf('function');
    });

    it('refuses a cut bar at the loop end even when a meter change opens there', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 6,
        });
        timeSignatureMapStore.set({ changes: [{ id: 'cut', beat: 6, numerator: 3, denominator: 4 }] });
        publishAnchor([]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledWith('looping');
    });

    it.each([10.04, 10.2])('uses a pending seam on either side of its audio instant at %s', (currentTime) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        playheadClockRef.beat = 7.9;
        publishAnchor([]);
        playheadClockRef.pendingLoopSeam = {
            generation: schedulerSession.generation,
            anchorBeat: 7.9,
            anchorAudioTimeSeconds: 10 + offset,
            tempo: 100,
            tempoMapChanges: [],
            audioTimeSeconds: 10.06 + offset,
            loopStart: 0,
            loopEnd: 8,
            passIndex: 1,
        };
        const programme = requireSchedule()({ ...clock, currentTime });
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(598_083 / sampleRate);
    });

    it('uses the committed seam frame instead of reconstructing the outgoing anchor', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        playheadClockRef.beat = 7.5;
        publishAnchor([]);
        playheadClockRef.pendingLoopSeam = {
            generation: schedulerSession.generation,
            anchorBeat: 7.5,
            anchorAudioTimeSeconds: 10 + offset,
            tempo: 100,
            tempoMapChanges: [],
            audioTimeSeconds: 10.3 + 4 / sampleRate,
            loopStart: 0,
            loopEnd: 8,
            passIndex: 1,
        };
        const programme = requireSchedule()({ ...clock, currentTime: 10.1 });
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(494_404 / sampleRate);
    });

    it('allows a mixed run-up when the selected bar lies inside a constant cycle', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 8,
            loopEnd: 16,
        });
        playheadClockRef.beat = 7;
        publishAnchor([
            { id: 'early', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'cycle', beat: 8, tempo: 100, curve: 'instant' },
        ]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments[0]?.startTime).toBe(504_003 / sampleRate);
    });

    it('stops queued sound on a loop edit and admits a successor after clock commit', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([]);
        const stop = vi.fn();
        const programme = requireSchedule()({ ...clock, stop });
        dispose = programme?.dispose;
        transportStore.set({ ...transportStore.value!, loopEnd: 12 });
        expect(stop).toHaveBeenCalledOnce();
        dispose?.();
        publishAnchor([]);
        const successor = requireSchedule()(clock);
        dispose = successor?.dispose;
        expect(successor?.segments).toHaveLength(1);
    });

    it('refuses held clocks even with multiple tempo changes', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([
            { id: 'start', beat: 0, tempo: 100, curve: 'instant' },
            { id: 'step', beat: 4, tempo: 120, curve: 'instant' },
            { id: 'second', beat: 6, tempo: 130, curve: 'instant' },
        ]);
        const unavailable = vi.fn();
        playheadClockRef.hold = { generation: schedulerSession.generation, beat: 1.5 };
        expect(prepareTempoSyncedPreview(120, unavailable)).toBeNull();
        expect(unavailable).toHaveBeenLastCalledWith('clock');
        playheadClockRef.hold = null;
    });

    it.each([
        { beat: 4, accepted: true },
        { beat: 3, accepted: false },
    ])('admits an unchanged meter marker only on the existing grid at $beat', ({ beat, accepted }) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        timeSignatureMapStore.set({ changes: [{ id: 'marker', beat, numerator: 4, denominator: 4 }] });
        publishAnchor([]);
        const unavailable = vi.fn();
        const programme = prepareTempoSyncedPreview(120, unavailable)?.(clock);
        dispose = programme?.dispose;
        expect(Boolean(programme)).toBe(accepted);
        expect(unavailable.mock.calls).toEqual(accepted ? [] : [['looping']]);
    });

    it('accepts a non-dyadic physical bar line as the loop start', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            timeSignatureNumerator: 1,
            timeSignatureDenominator: 3,
            isLooping: true,
            loopStart: 20 / 3,
            loopEnd: 28 / 3,
        });
        playheadClockRef.beat = 7;
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toHaveLength(1);
    });

    it('launches on a reachable bar before the loop when the run-up matches the cycle', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 8,
            loopEnd: 16,
        });
        publishAnchor([]);
        const programme = requireSchedule()(clock);
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 552_003 / sampleRate, endTime: 1_012_803 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
        ]);
    });

    it('refuses a pre-loop launch when its run-up tempo differs from the cycle', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 8,
            loopEnd: 16,
        });
        publishAnchor([
            { id: 'early', beat: 0, tempo: 120, curve: 'instant' },
            { id: 'cycle', beat: 8, tempo: 100, curve: 'instant' },
        ]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it.each([
        { anchorFrame: 960_000, currentFrame: 960_000, expectedFrame: 964_800 },
        { anchorFrame: 960_000, currentFrame: 960_128, expectedFrame: 1_080_000 },
        { anchorFrame: 960_896, currentFrame: 960_896, expectedFrame: 965_696 },
        { anchorFrame: 960_896, currentFrame: 961_024, expectedFrame: 1_080_896 },
    ])(
        'admits the earliest whole-frame downbeat from context frame $currentFrame',
        ({ anchorFrame, currentFrame, expectedFrame }) => {
            transportStore.set({
                ...defaultTransportState,
                isPlaying: true,
                tempo: 100,
                isLooping: true,
                loopStart: 0,
                loopEnd: 8,
            });
            playheadClockRef.beat = 4 - 1 / 6;
            playheadClockRef.audioTimeSeconds = anchorFrame / sampleRate;
            publishAnchor([]);
            const programme = requireSchedule()({ ...clock, currentTime: currentFrame / sampleRate });
            dispose = programme?.dispose;
            expect(programme?.segments[0]?.startTime).toBe(expectedFrame / sampleRate);
        }
    );

    it('moves a bar one frame before the lead cutoff to the next loop seam', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([]);
        const programme = requireSchedule()({ ...clock, currentTime: 547_204 / sampleRate });
        dispose = programme?.dispose;
        expect(programme?.segments).toEqual([
            { startTime: 667_203 / sampleRate, endTime: 1_128_003 / sampleRate, sourceOffset: 0, playbackRate: 5 / 6 },
        ]);
    });

    it.each([8, 9])('refuses an anchor at or beyond loop end at beat %s', (beat) => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        playheadClockRef.beat = beat;
        publishAnchor([]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(120, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('looping');
    });

    it('refuses source repitch above the admitted range', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(0.5, unavailable)?.(clock)).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('source-tempo');
    });

    it('refuses a one-source-frame buffer that ends before a single output frame', () => {
        transportStore.set({
            ...defaultTransportState,
            isPlaying: true,
            tempo: 100,
            isLooping: true,
            loopStart: 0,
            loopEnd: 8,
        });
        publishAnchor([]);
        const unavailable = vi.fn();
        expect(prepareTempoSyncedPreview(40, unavailable)?.({ ...clock, bufferDuration: 1 / sampleRate })).toBeNull();
        expect(unavailable).toHaveBeenCalledExactlyOnceWith('clock');
    });

    it('rejects the outgoing ticket if the scheduler relocated while the file was loading', () => {
        const onUnavailable = vi.fn();
        const schedule = prepareTempoSyncedPreview(120, onUnavailable);
        expect(schedule).toBeTypeOf('function');
        advanceSchedulerDiscontinuityEpoch();
        publishAnchor([]);
        expect(schedule?.(clock)).toBeNull();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('timing-changed');
    });

    it('stops an already armed preview on a meter edit and releases its clock observer', () => {
        const onUnavailable = vi.fn();
        const schedule = prepareTempoSyncedPreview(120, onUnavailable);
        expect(schedule).toBeTypeOf('function');
        const stop = vi.fn(() => dispose?.());
        const programme = schedule?.({ ...clock, stop });
        expect(programme?.segments).toHaveLength(1);
        dispose = programme?.dispose;

        timeSignatureMapStore.set({ changes: [{ id: 'new-bar', beat: 2.5, numerator: 7, denominator: 8 }] });

        expect(stop).toHaveBeenCalledOnce();
        expect(onUnavailable).toHaveBeenCalledExactlyOnceWith('timing-changed');
        expect(schedulerSession.observeTempoPreviewClock).toBeNull();
    });
});
