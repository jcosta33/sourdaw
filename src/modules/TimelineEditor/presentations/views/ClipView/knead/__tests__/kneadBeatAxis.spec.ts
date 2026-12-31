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

type CellsInput = { clip?: Clip; warpState?: WarpStateLike; clock?: TempoSourceClock };

const cellsOf = ({ clip = audioClip(), warpState = UNWARPED, clock = AT_120 }: CellsInput): KneadBeatCell[] =>
    resolveKneadBeatCells(buildKneadBeatAxis({ clip, warpState, sourceDurationSeconds: 60, clock }), VIEW);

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

    it('has no lines without a clip', () => {
        expect(
            resolveKneadBeatCells(
                buildKneadBeatAxis({
                    clip: undefined,
                    warpState: UNWARPED,
                    sourceDurationSeconds: 60,
                    clock: AT_120,
                }),
                VIEW
            )
        ).toEqual([]);
    });
});
