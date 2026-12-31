import { describe, expect, it } from 'vitest';

import { type Clip } from '#/modules/Arrangement/stores';
import { type TempoSourceClock } from '#/modules/Transport/stores';
import { type WarpStateLike } from '#/utils/audioWarpMap';

import { buildKneadBeatAxis, type KneadBeatCell, resolveKneadBeatCells } from '../kneadBeatAxis';
import { type KneadView } from '../kneadEditorModel';

const UNWARPED: WarpStateLike = { enabled: false, markers: [], originalTempo: null };
const AT_120: TempoSourceClock = { tempo: 120, changes: [] };
// One hundred pixels to a source second, so a beat at 120 BPM is 50 px.
const VIEW: KneadView = {
    width: 2000,
    height: 329,
    rowHeight: 24,
    scrollLeft: 0,
    scrollTop: 0,
    pixelsPerSecond: 100,
    window: { startSeconds: 0, endSeconds: 8 },
};

const audioClip = (overrides: Partial<Clip> = {}): Clip => ({
    id: 'clip-1',
    trackId: 'track-1',
    name: 'Clip',
    startBeat: 0,
    endBeat: 4,
    type: 'audio',
    audioBufferId: 'buffer-1',
    fadeInBeats: 0,
    fadeOutBeats: 0,
    gain: 1,
    color: '',
    locked: false,
    muted: false,
    ...overrides,
});

type CellsInput = {
    clip?: Clip;
    warpState?: WarpStateLike;
    clock?: TempoSourceClock;
    sourceDurationSeconds?: number;
    view?: KneadView;
};

const cellsOf = ({
    clip = audioClip(),
    warpState = UNWARPED,
    clock = AT_120,
    sourceDurationSeconds = 60,
    view = VIEW,
}: CellsInput): KneadBeatCell[] =>
    resolveKneadBeatCells(buildKneadBeatAxis({ clip, warpState, sourceDurationSeconds, clock }), view);

/** The display's own scale, so that a beat at 120 BPM is 150 px, from the source second at its left edge. */
const viewFrom = (startSeconds: number): KneadView => ({
    ...VIEW,
    pixelsPerSecond: 300,
    window: { startSeconds, endSeconds: startSeconds + 8 },
});

// A looped clip whose first pass starts its source over partway through.
const startTrimmedLoop = (loopOriginBeat: number): Clip =>
    audioClip({
        startBeat: 2,
        endBeat: 10,
        loopEnabled: true,
        loopLength: 4,
        loopOriginBeat,
        audioOffsetSeconds: 1,
        audioLoopStartSeconds: 0,
        audioLoopPassEntrySeconds: 1,
        audioLoopPassOriginBeat: 2,
    });

const extentOf = (cell: KneadBeatCell | undefined): number[] =>
    [cell?.lowBeat, cell?.fromX, cell?.toX].map((value) => Math.round((value ?? Number.NaN) * 10) / 10);

const lineXs = (cells: KneadBeatCell[]): number[] => cells.map((cell) => Math.round(cell.fromX));

describe('resolveKneadBeatCells', () => {
    it('spaces the beat lines evenly at one tempo', () => {
        expect(lineXs(cellsOf({}))).toEqual([0, 50, 100, 150, 200]);
    });

    it('follows a tempo change inside the clip', () => {
        const clock: TempoSourceClock = {
            tempo: 120,
            changes: [
                { id: 'start', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'slow', beat: 2, tempo: 60, curve: 'instant' },
            ],
        };

        expect(lineXs(cellsOf({ clock }))).toEqual([0, 50, 100, 200, 300]);
    });

    it('puts the beats of a stretched clip where its source is heard', () => {
        const clip = audioClip({ stretchMode: 'repitch', stretchRatio: 2 });

        expect(lineXs(cellsOf({ clip }))).toEqual([0, 100, 200, 300, 400]);
    });

    it('bends the beat lines with the warp markers', () => {
        const warpState: WarpStateLike = {
            enabled: true,
            originalTempo: 120,
            markers: [
                { originalBeat: 0, warpedBeat: 0 },
                { originalBeat: 2, warpedBeat: 3 },
                { originalBeat: 4, warpedBeat: 4 },
            ],
        };

        const xs = lineXs(cellsOf({ warpState }));

        // Source beat 2 sounds at song beat 3, so the first three beats share its 100 px.
        expect(xs[3]).toBe(100);
        expect(xs[1]).toBe(33);
    });

    it('shows the first pass of a looped clip only', () => {
        const clip = audioClip({ endBeat: 16, loopEnabled: true, loopLength: 4 });

        const cells = cellsOf({ clip });

        expect(cells.map((cell) => cell.beat)).toEqual([0, 1, 2, 3, 4]);
        expect(lineXs(cells)).toEqual([0, 50, 100, 150, 200]);
    });

    it('reads the end of the beat before a loop seam from its own side', () => {
        const cells = cellsOf({ clip: startTrimmedLoop(0), view: viewFrom(1) });

        expect(extentOf(cells.find((cell) => cell.beat === 3))).toEqual([3, 150, 300]);
    });

    it('splits a beat inside which the source starts over', () => {
        const cells = cellsOf({ clip: startTrimmedLoop(0.5), view: viewFrom(0) });

        expect(cells.filter((cell) => cell.beat === 4).map(extentOf)).toEqual([
            [4, 600, 675],
            [4.5, 0, 75],
        ]);
    });

    it('reads a beat from the new side of a restart a rounding error after it', () => {
        const startBeat = 14 / 3;
        const clip = audioClip({
            startBeat,
            endBeat: startBeat + 8,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 3,
            stretchMode: 'repitch',
            stretchRatio: 2,
            audioOffsetSeconds: 0.8333333333333335,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0.8333333333333335,
            audioLoopPassOriginBeat: startBeat,
        });

        const cells = cellsOf({ clip, view: viewFrom(0.8333333333333335) });

        expect(extentOf(cells.find((cell) => cell.beat === 7))).toEqual([7, -250, 50]);
    });

    it('reads a snap line from the new side of a restart just after it', () => {
        const cells = cellsOf({ clip: startTrimmedLoop(0.25 + 1e-9), view: viewFrom(0) });
        const snapXs = cells.filter((cell) => cell.beat === 4).flatMap((cell) => cell.snapXs);

        expect(snapXs.map((x) => Math.round(x * 10) / 10)).toEqual([0, 37.5, 75]);
    });

    it('keeps the snap line that stands where the recording ends', () => {
        const cells = cellsOf({ clip: audioClip({ endBeat: 8 }), sourceDurationSeconds: 3.875, view: viewFrom(0) });

        expect(cells.at(-1)?.snapXs.map((x) => Math.round(x * 10) / 10)).toEqual([1087.5, 1125, 1162.5]);
    });

    it('keeps the beat in which the recording ends, at its true width', () => {
        const cells = cellsOf({ clip: audioClip({ endBeat: 8 }), sourceDurationSeconds: 3.8, view: viewFrom(0) });

        expect(cells.map((cell) => cell.beat)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(extentOf(cells.at(-1))).toEqual([7, 1050, 1140]);
        expect(cells.at(-1)?.beatWidth).toBeCloseTo(150);
    });

    it('keeps a first beat that begins before the recording', () => {
        const cells = cellsOf({ clip: audioClip({ audioOffsetSeconds: -0.1 }), view: viewFrom(-0.1) });

        expect(extentOf(cells[0])).toEqual([0, 0, 150]);
    });

    it('gives no beat line to a beat that begins before the recording, only its snap lines', () => {
        const cells = cellsOf({ clip: audioClip({ audioOffsetSeconds: -0.1 }), view: viewFrom(-0.1) });

        expect(cells.map((cell) => cell.hasBeatLine)).toEqual([false, true, true, true, true]);
        expect(cells[0]?.snapXs.map((x) => Math.round(x * 10) / 10)).toEqual([37.5, 75, 112.5]);
    });

    it('has no lines without a clip', () => {
        expect(
            resolveKneadBeatCells(
                buildKneadBeatAxis({ clip: undefined, warpState: UNWARPED, sourceDurationSeconds: 60, clock: AT_120 }),
                VIEW
            )
        ).toEqual([]);
    });
});
