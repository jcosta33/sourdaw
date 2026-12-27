import { describe, expect, it } from 'vitest';

import { planTimelineMapRestoreTransition } from '../planTimelineMapRestoreTransition';
import { timelineMapTimeStateCodec } from '../timelineMapTimeStateCodec';

import type { TempoChange, TempoMapStoreState } from '../../../stores/tempoMapStore';
import type { TimeSignatureChange, TimeSignatureMapStoreState } from '../../../stores/timeSignatureMapStore';

type MapStatePair = {
    tempo: TempoMapStoreState;
    timeSignature: TimeSignatureMapStoreState;
};

function tempo(id: string, beat: number, bpm = 120, curve: TempoChange['curve'] = 'instant'): TempoChange {
    return { id, beat, tempo: bpm, curve };
}

function meter(id: string, beat: number, numerator = 4, denominator = 4): TimeSignatureChange {
    return { id, beat, numerator, denominator };
}

function pair(tempoChanges: TempoChange[], meterChanges: TimeSignatureChange[]): MapStatePair {
    return {
        tempo: { changes: tempoChanges },
        timeSignature: { changes: meterChanges },
    };
}

function runTransition(expected: MapStatePair, replacement: MapStatePair, live: MapStatePair) {
    const expectedSnapshot = timelineMapTimeStateCodec.encodeState({
        tempoState: expected.tempo,
        timeSignatureState: expected.timeSignature,
    });
    const replacementSnapshot = timelineMapTimeStateCodec.encodeState({
        tempoState: replacement.tempo,
        timeSignatureState: replacement.timeSignature,
    });
    const capturedSnapshot = timelineMapTimeStateCodec.encodeState({
        tempoState: live.tempo,
        timeSignatureState: live.timeSignature,
    });
    if (!expectedSnapshot || !replacementSnapshot || !capturedSnapshot) {
        throw new Error('Expected valid fixture snapshots');
    }

    const validatedPlan = timelineMapTimeStateCodec.decodeRestorePlan({
        version: 1,
        expected: expectedSnapshot,
        replacement: replacementSnapshot,
    });
    if (!validatedPlan) {
        throw new Error('Expected valid fixture restore plan');
    }

    return planTimelineMapRestoreTransition({
        capturedTempoState: live.tempo,
        capturedTimeSignatureState: live.timeSignature,
        capturedSnapshot,
        validatedPlan,
    });
}

describe('planTimelineMapRestoreTransition', () => {
    it('allows arbitrary peer edits on a no-op map while reverting the changed map', () => {
        const expected = pair([tempo('t0', 0, 120)], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]);
        const replacement = pair([tempo('t0', 0, 120)], [meter('m0', 0, 4, 4)]);
        const live = pair(
            [tempo('t0', 0, 95, 'linear'), tempo('peer-t1', 4, 150, 'instant')],
            [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]
        );

        const result = runTransition(expected, replacement, live);

        expect(result).not.toBeNull();
        expect(result?.tempoHasChanges).toBe(false);
        expect(result?.timeSignatureHasChanges).toBe(true);
        expect(result?.replacementTempoState).toBe(live.tempo);
        expect(result?.replacementTimeSignatureState.changes).toEqual([meter('m0', 0, 4, 4)]);
    });

    it('preserves disjoint peer edits symmetrically across undo and redo', () => {
        const beforeOp = pair(
            [tempo('t0', 0, 120), tempo('t-shift', 8, 130)],
            [meter('m0', 0, 4, 4), meter('m-shift', 8, 3, 4)]
        );
        const afterOp = pair(
            [tempo('t0', 0, 120), tempo('t-shift', 10, 130)],
            [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4), meter('m-shift', 10, 3, 4)]
        );
        const liveAfterPeer = pair(
            [
                tempo('t0', 0, 100),
                tempo('t-shift', 10, 130),
                tempo('peer-ramp-a', 20, 110, 'linear'),
                tempo('peer-ramp-b', 24, 140, 'instant'),
            ],
            [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4), meter('m-shift', 10, 3, 4), meter('peer-m', 64, 6, 8)]
        );

        const undoResult = runTransition(afterOp, beforeOp, liveAfterPeer);
        expect(undoResult).not.toBeNull();
        expect(undoResult?.replacementTempoState.changes).toEqual([
            tempo('t0', 0, 100),
            tempo('t-shift', 8, 130),
            tempo('peer-ramp-a', 20, 110, 'linear'),
            tempo('peer-ramp-b', 24, 140, 'instant'),
        ]);
        expect(undoResult?.replacementTimeSignatureState.changes).toEqual([
            meter('m0', 0, 4, 4),
            meter('m-shift', 8, 3, 4),
            meter('peer-m', 64, 6, 8),
        ]);

        const liveAfterUndo = pair(
            undoResult!.replacementTempoState.changes,
            undoResult!.replacementTimeSignatureState.changes
        );
        const redoResult = runTransition(beforeOp, afterOp, liveAfterUndo);
        expect(redoResult).not.toBeNull();
        expect(redoResult?.replacementTempoState.changes).toEqual(liveAfterPeer.tempo.changes);
        expect(redoResult?.replacementTimeSignatureState.changes).toEqual(liveAfterPeer.timeSignature.changes);
    });

    it('preserves negative-zero beats on both preserved peer rows and restored rows and detaches objects', () => {
        const expected = pair([tempo('t-shift', 10, 130)], [meter('m-shift', 6, 3, 4)]);
        const replacement = pair([tempo('t-shift', 8, 130)], [meter('m-shift', -0, 3, 4)]);
        const peerTempo = tempo('peer-t0', -0, 99);
        const peerMeter = meter('peer-m16', 16, 5, 4);
        const live = pair([peerTempo, tempo('t-shift', 10, 130)], [meter('m-shift', 6, 3, 4), peerMeter]);

        const result = runTransition(expected, replacement, live);
        expect(result).not.toBeNull();

        const resultPeerTempo = result?.replacementTempoState.changes.find((row) => row.id === 'peer-t0');
        const resultRestoredMeter = result?.replacementTimeSignatureState.changes.find((row) => row.id === 'm-shift');
        const resultPeerMeter = result?.replacementTimeSignatureState.changes.find((row) => row.id === 'peer-m16');

        expect(Object.is(resultPeerTempo?.beat, -0)).toBe(true);
        expect(Object.is(resultRestoredMeter?.beat, -0)).toBe(true);
        expect(resultPeerTempo).not.toBe(peerTempo);
        expect(resultPeerMeter).not.toBe(peerMeter);
    });

    it('rejects a peer sign-of-zero change on a touched row', () => {
        const expected = pair([tempo('t0', -0, 120), tempo('t-shift', 6, 130)], [meter('m0', 0, 4, 4)]);
        const replacement = pair([tempo('t0', 0, 120), tempo('t-shift', 4, 130)], [meter('m0', 0, 4, 4)]);
        const live = pair([tempo('t0', 0, 120), tempo('t-shift', 6, 130)], [meter('m0', 0, 4, 4)]);

        expect(runTransition(expected, replacement, live)).toBeNull();
    });

    it('supports synthetic duplicate-ID or unsorted maps only on exact whole-map match', () => {
        const expected = pair([tempo('dup', 8, 130), tempo('dup', 4, 120)], [meter('m0', 0, 4, 4)]);
        const replacement = pair([tempo('dup', 4, 120), tempo('dup', 6, 130)], [meter('m0', 0, 4, 4)]);

        const exactMatch = runTransition(expected, replacement, expected);
        expect(exactMatch).not.toBeNull();
        expect(exactMatch?.replacementTempoState.changes).toEqual(replacement.tempo.changes);

        const driftedLive = pair(
            [tempo('dup', 8, 130), tempo('dup', 4, 120), tempo('peer', 32, 100)],
            [meter('m0', 0, 4, 4)]
        );
        expect(runTransition(expected, replacement, driftedLive)).toBeNull();
    });

    it('fails atomically when one map is mergeable and the other conflicts', () => {
        const expected = pair([tempo('t-shift', 10, 130)], [meter('m-carry', 6, 4, 4)]);
        const replacement = pair([tempo('t-shift', 8, 130)], []);
        const live = pair([tempo('t-shift', 10, 130), tempo('peer', 0, 90)], [meter('m-carry', 6, 3, 4)]);

        expect(runTransition(expected, replacement, live)).toBeNull();
    });

    it.each([
        {
            name: 'peer edits a removed carried meter',
            expected: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]),
            replacement: pair([], [meter('m0', 0, 4, 4)]),
            live: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 3, 4)]),
        },
        {
            name: 'peer deletes a removed carried meter',
            expected: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]),
            replacement: pair([], [meter('m0', 0, 4, 4)]),
            live: pair([], [meter('m0', 0, 4, 4)]),
        },
        {
            name: 'peer edits a shifted tempo row',
            expected: pair([tempo('t-shift', 10, 130)], []),
            replacement: pair([tempo('t-shift', 8, 130)], []),
            live: pair([tempo('t-shift', 10, 135)], []),
        },
        {
            name: 'peer collides with a restored ID',
            expected: pair([tempo('t0', 0, 120)], []),
            replacement: pair([tempo('t0', 0, 120), tempo('t-restored', 4, 140)], []),
            live: pair([tempo('t0', 0, 120), tempo('t-restored', 20, 90)], []),
        },
        {
            name: 'peer adds a row on a touched beat',
            expected: pair([tempo('t0', 0, 120), tempo('t-arrival', 4, 130)], []),
            replacement: pair([tempo('t0', 0, 120)], []),
            live: pair([tempo('t0', 0, 120), tempo('t-arrival', 4, 130), tempo('peer-same-beat', 4, 150)], []),
        },
        {
            name: 'peer reorders rows on a touched beat',
            expected: pair([tempo('a', 4, 120), tempo('b', 4, 150)], []),
            replacement: pair([tempo('b', 4, 150), tempo('a', 4, 120)], []),
            live: pair([tempo('b', 4, 150), tempo('a', 4, 120), tempo('peer', 20, 100)], []),
        },
        {
            name: 'peer edits the predecessor of a split linear ramp',
            expected: pair(
                [
                    tempo('r0', 0, 100, 'linear'),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('t', 10, 160),
                ],
                []
            ),
            replacement: pair([tempo('r0', 0, 100, 'linear'), tempo('t', 8, 160)], []),
            live: pair(
                [
                    tempo('r0', 0, 110, 'linear'),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('t', 10, 160),
                ],
                []
            ),
        },
        {
            name: 'peer switches the predecessor of a split linear ramp to instant',
            expected: pair(
                [
                    tempo('r0', 0, 100, 'linear'),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('t', 10, 160),
                ],
                []
            ),
            replacement: pair([tempo('r0', 0, 100, 'linear'), tempo('t', 8, 160)], []),
            live: pair(
                [
                    tempo('r0', 0, 100, 'instant'),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('t', 10, 160),
                ],
                []
            ),
        },
        {
            name: 'peer inserts a point before the arrival of a split linear ramp',
            expected: pair(
                [
                    tempo('r0', 0, 100, 'linear'),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('t', 10, 160),
                ],
                []
            ),
            replacement: pair([tempo('r0', 0, 100, 'linear'), tempo('t', 8, 160)], []),
            live: pair(
                [
                    tempo('r0', 0, 100, 'linear'),
                    tempo('peer', 2, 115),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('t', 10, 160),
                ],
                []
            ),
        },
        {
            name: 'peer inserts a point inside a resumed linear ramp segment',
            expected: pair(
                [
                    tempo('r0', 0, 100, 'linear'),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('t', 10, 160),
                ],
                []
            ),
            replacement: pair([tempo('r0', 0, 100, 'linear'), tempo('t', 8, 160)], []),
            live: pair(
                [
                    tempo('r0', 0, 100, 'linear'),
                    tempo('arr', 4, 130),
                    tempo('cont', 6, 130, 'linear'),
                    tempo('peer', 8, 145),
                    tempo('t', 10, 160),
                ],
                []
            ),
        },
        {
            name: 'peer inserts a point inside a restored cut linear ramp',
            expected: pair([tempo('r0', 0, 100, 'linear'), tempo('arr', 4, 130), tempo('t', 8, 160)], []),
            replacement: pair([tempo('r0', 0, 100, 'linear'), tempo('t', 8, 160)], []),
            live: pair(
                [tempo('r0', 0, 100, 'linear'), tempo('arr', 4, 130), tempo('peer', 6, 145), tempo('t', 8, 160)],
                []
            ),
        },
        {
            name: 'peer switches an untouched instant predecessor to linear ramping into a shifted row',
            expected: pair([tempo('t0', 0, 120, 'instant'), tempo('t-shift', 10, 150)], []),
            replacement: pair([tempo('t0', 0, 120, 'instant'), tempo('t-shift', 8, 150)], []),
            live: pair([tempo('t0', 0, 120, 'linear'), tempo('t-shift', 10, 150)], []),
        },
        {
            name: 'peer adds a linear row ramping into a shifted row',
            expected: pair([tempo('t0', 0, 120, 'instant'), tempo('t-shift', 10, 150)], []),
            replacement: pair([tempo('t0', 0, 120, 'instant'), tempo('t-shift', 8, 150)], []),
            live: pair(
                [tempo('t0', 0, 120, 'instant'), tempo('peer', 4, 110, 'linear'), tempo('t-shift', 10, 150)],
                []
            ),
        },
        {
            name: 'peer inserts a row between a restored governing linear row and its target',
            expected: pair([tempo('t0', 0, 120, 'instant'), tempo('t-after', 12, 150, 'instant')], []),
            replacement: pair(
                [
                    tempo('t0', 0, 120, 'instant'),
                    tempo('t-restored', 6, 130, 'linear'),
                    tempo('t-after', 12, 150, 'instant'),
                ],
                []
            ),
            live: pair(
                [
                    tempo('t0', 0, 120, 'instant'),
                    tempo('peer', 8, 140, 'instant'),
                    tempo('t-after', 12, 150, 'instant'),
                ],
                []
            ),
        },
        {
            name: 'undo removes a covering row that flips an untouched linear row into governing',
            expected: pair(
                [tempo('a', 4, 120, 'linear'), tempo('b', 4, 150, 'instant'), tempo('c', 8, 180, 'instant')],
                []
            ),
            replacement: pair([tempo('a', 4, 120, 'linear'), tempo('c', 8, 180, 'instant')], []),
            live: pair(
                [
                    tempo('a', 4, 120, 'linear'),
                    tempo('b', 4, 150, 'instant'),
                    tempo('peer', 6, 140, 'instant'),
                    tempo('c', 8, 180, 'instant'),
                ],
                []
            ),
        },
        {
            name: 'redo adds a covering row that flips an untouched governing linear row out of governing',
            expected: pair([tempo('a', 4, 120, 'linear'), tempo('c', 8, 180, 'instant')], []),
            replacement: pair(
                [tempo('a', 4, 120, 'linear'), tempo('b', 4, 150, 'instant'), tempo('c', 8, 180, 'instant')],
                []
            ),
            live: pair(
                [tempo('a', 4, 120, 'linear'), tempo('peer', 6, 140, 'instant'), tempo('c', 8, 180, 'instant')],
                []
            ),
        },
        {
            name: 'pure cohort reorder flips an untouched linear row into governing',
            expected: pair(
                [tempo('a', 4, 120, 'linear'), tempo('b', 4, 150, 'instant'), tempo('c', 8, 180, 'instant')],
                []
            ),
            replacement: pair(
                [tempo('b', 4, 150, 'instant'), tempo('a', 4, 120, 'linear'), tempo('c', 8, 180, 'instant')],
                []
            ),
            live: pair(
                [
                    tempo('a', 4, 120, 'linear'),
                    tempo('b', 4, 150, 'instant'),
                    tempo('peer', 6, 140, 'instant'),
                    tempo('c', 8, 180, 'instant'),
                ],
                []
            ),
        },
        {
            name: 'peer edits the predecessor of a flat linear ramp whose target shifts',
            expected: pair([tempo('r0', 0, 120, 'linear'), tempo('t', 10, 120, 'instant')], []),
            replacement: pair([tempo('r0', 0, 120, 'linear'), tempo('t', 8, 120, 'instant')], []),
            live: pair([tempo('r0', 0, 100, 'linear'), tempo('t', 10, 120, 'instant')], []),
        },
    ])('rejects when $name', ({ expected, replacement, live }) => {
        expect(runTransition(expected, replacement, live)).toBeNull();
    });

    it('allows a governing-linear flip when the disjoint peer row sits past the target', () => {
        const expected = pair(
            [tempo('a', 4, 120, 'linear'), tempo('b', 4, 150, 'instant'), tempo('c', 8, 180, 'instant')],
            []
        );
        const replacement = pair([tempo('a', 4, 120, 'linear'), tempo('c', 8, 180, 'instant')], []);
        const live = pair(
            [
                tempo('a', 4, 120, 'linear'),
                tempo('b', 4, 150, 'instant'),
                tempo('c', 8, 180, 'instant'),
                tempo('peer', 12, 140, 'instant'),
            ],
            []
        );

        const result = runTransition(expected, replacement, live);
        expect(result).not.toBeNull();
        expect(result?.replacementTempoState.changes).toEqual([
            tempo('a', 4, 120, 'linear'),
            tempo('c', 8, 180, 'instant'),
            tempo('peer', 12, 140, 'instant'),
        ]);
    });

    it('reorders a touched same-beat cohort while preserving disjoint peer rows', () => {
        const expected = pair([tempo('a', 4, 120, 'instant'), tempo('b', 4, 150, 'instant')], []);
        const replacement = pair([tempo('b', 4, 150, 'instant'), tempo('a', 4, 120, 'instant')], []);
        const live = pair(
            [tempo('a', 4, 120, 'instant'), tempo('b', 4, 150, 'instant'), tempo('peer', 20, 100, 'instant')],
            []
        );

        const result = runTransition(expected, replacement, live);
        expect(result).not.toBeNull();
        expect(result?.replacementTempoState.changes).toEqual([
            tempo('b', 4, 150, 'instant'),
            tempo('a', 4, 120, 'instant'),
            tempo('peer', 20, 100, 'instant'),
        ]);
    });

    it('allows a peer point added past the target of a split linear ramp', () => {
        const expected = pair(
            [tempo('r0', 0, 100, 'linear'), tempo('arr', 4, 130), tempo('cont', 6, 130, 'linear'), tempo('t', 10, 160)],
            []
        );
        const replacement = pair([tempo('r0', 0, 100, 'linear'), tempo('t', 8, 160)], []);
        const live = pair(
            [
                tempo('r0', 0, 100, 'linear'),
                tempo('arr', 4, 130),
                tempo('cont', 6, 130, 'linear'),
                tempo('t', 10, 160),
                tempo('peer-after', 16, 140),
            ],
            []
        );

        const result = runTransition(expected, replacement, live);
        expect(result).not.toBeNull();
        expect(result?.replacementTempoState.changes).toEqual([
            tempo('r0', 0, 100, 'linear'),
            tempo('t', 8, 160),
            tempo('peer-after', 16, 140),
        ]);
    });

    it.each([
        {
            name: 'undo removes carried meter after peer edits governing predecessor',
            expected: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]),
            replacement: pair([], [meter('m0', 0, 4, 4)]),
            live: pair([], [meter('m0', 0, 3, 4), meter('m-carry', 6, 4, 4)]),
        },
        {
            name: 'redo adds carried meter after peer edits governing predecessor',
            expected: pair([], [meter('m0', 0, 4, 4)]),
            replacement: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]),
            live: pair([], [meter('m0', 0, 3, 4)]),
        },
        {
            name: 'undo removes carried meter after peer inserts intervening meter',
            expected: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]),
            replacement: pair([], [meter('m0', 0, 4, 4)]),
            live: pair([], [meter('m0', 0, 4, 4), meter('peer-m', 2, 3, 4), meter('m-carry', 6, 4, 4)]),
        },
        {
            name: 'redo adds carried meter after peer inserts intervening meter',
            expected: pair([], [meter('m0', 0, 4, 4)]),
            replacement: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]),
            live: pair([], [meter('m0', 0, 4, 4), meter('peer-m', 2, 3, 4)]),
        },
        {
            name: 'undo removes carried meter after peer deletes governing predecessor',
            expected: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]),
            replacement: pair([], [meter('m0', 0, 4, 4)]),
            live: pair([], [meter('m-carry', 6, 4, 4)]),
        },
        {
            name: 'undo removes carried meter after peer adds meter over empty implied predecessor',
            expected: pair([], [meter('m-carry', 6, 4, 4)]),
            replacement: pair([], []),
            live: pair([], [meter('peer-m', 0, 3, 4), meter('m-carry', 6, 4, 4)]),
        },
        {
            name: 'redo adds carried meter after peer adds meter over empty implied predecessor',
            expected: pair([], []),
            replacement: pair([], [meter('m-carry', 6, 4, 4)]),
            live: pair([], [meter('peer-m', 2, 3, 4)]),
        },
        {
            name: 'delete-time carried meter undo after peer edits governing predecessor',
            expected: pair([], [meter('m0', 0, 3, 4), meter('m-carry', 5, 3, 4), meter('m1', 6, 6, 8)]),
            replacement: pair([], [meter('m0', 0, 3, 4), meter('m1', 10, 6, 8)]),
            live: pair([], [meter('m0', 0, 4, 4), meter('m-carry', 5, 3, 4), meter('m1', 6, 6, 8)]),
        },
        {
            name: 'delete-time carried meter undo after peer inserts intervening meter',
            expected: pair([], [meter('m0', 0, 3, 4), meter('m-carry', 5, 3, 4), meter('m1', 6, 6, 8)]),
            replacement: pair([], [meter('m0', 0, 3, 4), meter('m1', 10, 6, 8)]),
            live: pair(
                [],
                [meter('m0', 0, 3, 4), meter('peer-m', 2, 4, 4), meter('m-carry', 5, 3, 4), meter('m1', 6, 6, 8)]
            ),
        },
    ])('rejects meter predecessor conflict when $name', ({ expected, replacement, live }) => {
        expect(runTransition(expected, replacement, live)).toBeNull();
    });

    it('allows editing an earlier non-governing meter before an added or removed carried meter', () => {
        const expected = pair([], [meter('m0', 0, 4, 4), meter('m1', 2, 3, 4), meter('m-carry', 6, 3, 4)]);
        const replacement = pair([], [meter('m0', 0, 4, 4), meter('m1', 2, 3, 4)]);
        const live = pair([], [meter('m0', 0, 5, 4), meter('m1', 2, 3, 4), meter('m-carry', 6, 3, 4)]);

        const result = runTransition(expected, replacement, live);
        expect(result).not.toBeNull();
        expect(result?.replacementTimeSignatureState.changes).toEqual([meter('m0', 0, 5, 4), meter('m1', 2, 3, 4)]);
    });

    it('allows editing an earlier meter during a whole-bar shift with no added or removed meter', () => {
        const expected = pair([], [meter('m0', 0, 4, 4), meter('m-shift', 12, 3, 4)]);
        const replacement = pair([], [meter('m0', 0, 4, 4), meter('m-shift', 8, 3, 4)]);
        const live = pair([], [meter('m0', 0, 5, 4), meter('m-shift', 12, 3, 4)]);

        const result = runTransition(expected, replacement, live);
        expect(result).not.toBeNull();
        expect(result?.replacementTimeSignatureState.changes).toEqual([
            meter('m0', 0, 5, 4),
            meter('m-shift', 8, 3, 4),
        ]);
    });

    it('allows adding a disjoint meter after a removed carried meter', () => {
        const expected = pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4)]);
        const replacement = pair([], [meter('m0', 0, 4, 4)]);
        const live = pair([], [meter('m0', 0, 4, 4), meter('m-carry', 6, 4, 4), meter('peer-m', 64, 6, 8)]);

        const result = runTransition(expected, replacement, live);
        expect(result).not.toBeNull();
        expect(result?.replacementTimeSignatureState.changes).toEqual([
            meter('m0', 0, 4, 4),
            meter('peer-m', 64, 6, 8),
        ]);
    });
});
