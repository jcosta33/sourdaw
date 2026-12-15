import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createTrack, type Clip } from '../../../models/Track';
import { type TimelineEditingState } from '../../../stores/timelineEditingStore';
import { getTrackStoreState } from '../../getTrackStoreState';
import { planRippleMove } from '../planRippleMove';

const { timelineEditingStoreMock } = vi.hoisted(() => ({
    timelineEditingStoreMock: { value: null as Partial<TimelineEditingState> | null },
}));

vi.mock('../../getTrackStoreState', () => ({
    getTrackStoreState: vi.fn(),
}));

vi.mock('../../../stores/timelineEditingStore', () => ({
    timelineEditingStore: timelineEditingStoreMock,
}));

function makeClip(id: string, startBeat: number, endBeat: number): Clip {
    return {
        id,
        trackId: 't1',
        name: id,
        startBeat,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#000',
        locked: false,
        muted: false,
    };
}

describe('planRippleMove', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should return null if ripple editing is disabled', () => {
        timelineEditingStoreMock.value = { rippleEditing: false };
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 0, newStartBeat: 2, clipDuration: 2 })
        ).toBeNull();
    });

    it('cancels source gap-close and destination-open for downstream clips on a rightward move across a gap', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'T1', kind: 'midi' }),
                    clips: [makeClip('c1', 0, 2), makeClip('c2', 2, 4), makeClip('c3', 10, 12), makeClip('c4', 12, 14)],
                },
            ],
            selectedTrackId: null,
        });

        // Move c1 [0, 2) to 8 (duration 2).
        // Step 1 (gap close -2): c2 -> [0, 2), c3 -> [8, 10), c4 -> [10, 12).
        // Step 2 (dest open +2 at 8): c3 and c4 shift back to [10, 12) and [12, 14) (net 0).
        // Only c2 has a net shift (-2); total timeline length stays 14.
        const plan = planRippleMove({
            trackId: 't1',
            clipId: 'c1',
            oldStartBeat: 0,
            newStartBeat: 8,
            clipDuration: 2,
        });

        expect(plan?.gapClosedClips.map((shift) => shift.clipId)).toEqual(['c2']);
        expect(plan?.destinationOpenedClips.map((shift) => shift.clipId)).toEqual([]);
    });

    it('closes the source gap without inflating downstream clips on a contiguous rightward move', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'T1', kind: 'midi' }),
                    clips: [makeClip('a', 0, 4), makeClip('b', 4, 8), makeClip('c', 8, 12), makeClip('d', 12, 16)],
                },
            ],
            selectedTrackId: null,
        });

        // Moving a [0, 4) to 4: b closes the gap (-4 -> [0, 4)); c and d cancel (-4 + 4 = 0).
        const swapAdjacent = planRippleMove({
            trackId: 't1',
            clipId: 'a',
            oldStartBeat: 0,
            newStartBeat: 4,
            clipDuration: 4,
        });
        expect(swapAdjacent?.gapClosedClips.map((shift) => shift.clipId)).toEqual(['b']);
        expect(swapAdjacent?.destinationOpenedClips.map((shift) => shift.clipId)).toEqual([]);

        // Moving a [0, 4) to 8: b and c close the gap (-4 -> [0, 4), [4, 8)); d cancels (-4 + 4 = 0).
        const movePastTwo = planRippleMove({
            trackId: 't1',
            clipId: 'a',
            oldStartBeat: 0,
            newStartBeat: 8,
            clipDuration: 4,
        });
        expect(movePastTwo?.gapClosedClips.map((shift) => shift.clipId)).toEqual(['b', 'c']);
        expect(movePastTwo?.destinationOpenedClips.map((shift) => shift.clipId)).toEqual([]);
    });

    it('cancels trailing clips past the closed source gap on a leftward ripple move', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'T1', kind: 'midi' }),
                    clips: [makeClip('a', 0, 4), makeClip('b', 4, 8), makeClip('c', 8, 12), makeClip('d', 12, 16)],
                },
            ],
            selectedTrackId: null,
        });

        // Moving c [8, 12) to 0: a and b open destination (+4); d closes [8, 12) and opens at 0 (net 0).
        const toStart = planRippleMove({
            trackId: 't1',
            clipId: 'c',
            oldStartBeat: 8,
            newStartBeat: 0,
            clipDuration: 4,
        });
        expect(toStart?.gapClosedClips.map((shift) => shift.clipId)).toEqual([]);
        expect(toStart?.destinationOpenedClips.map((shift) => shift.clipId)).toEqual(['a', 'b']);

        // Moving c [8, 12) to 4: a stays put; b opens destination (+4); d cancels (net 0).
        const toMiddle = planRippleMove({
            trackId: 't1',
            clipId: 'c',
            oldStartBeat: 8,
            newStartBeat: 4,
            clipDuration: 4,
        });
        expect(toMiddle?.gapClosedClips.map((shift) => shift.clipId)).toEqual([]);
        expect(toMiddle?.destinationOpenedClips.map((shift) => shift.clipId)).toEqual(['b']);
    });

    it('keeps both net-backward and net-forward shifts when a pre-existing clip starts inside the source span', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'T1', kind: 'midi' }),
                    clips: [
                        makeClip('moved', 0, 4),
                        makeClip('overlap', 2, 5),
                        makeClip('afterSource', 4, 8),
                        makeClip('downstream', 8, 12),
                    ],
                },
            ],
            selectedTrackId: null,
        });

        const plan = planRippleMove({
            trackId: 't1',
            clipId: 'moved',
            oldStartBeat: 0,
            newStartBeat: 2,
            clipDuration: 4,
        });

        expect(plan?.gapClosedClips.map((shift) => shift.clipId)).toEqual(['afterSource']);
        expect(plan?.destinationOpenedClips.map((shift) => shift.clipId)).toEqual(['overlap']);
    });

    it('classifies non-dyadic floating-point boundaries with beat tolerance', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'T1', kind: 'midi' }),
                    clips: [makeClip('c1', 0.1, 0.3), makeClip('c2', 0.3, 0.5), makeClip('c3', 0.6, 0.8)],
                },
            ],
            selectedTrackId: null,
        });

        // 0.1 + 0.2 === 0.30000000000000004 > 0.3, and 0.6 - 0.2 === 0.39999999999999997 < 0.4.
        // Without tolerance, c2 fails to close the gap and c3 fails to cancel at newStartBeat=0.4.
        const plan = planRippleMove({
            trackId: 't1',
            clipId: 'c1',
            oldStartBeat: 0.1,
            newStartBeat: 0.4,
            clipDuration: 0.2,
        });

        expect(plan?.gapClosedClips.map((shift) => shift.clipId)).toEqual(['c2']);
        expect(plan?.destinationOpenedClips.map((shift) => shift.clipId)).toEqual([]);
    });

    it('returns empty shift lists for non-positive duration, negative bounds, or non-finite inputs', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        const setClips = (clips: Clip[]) => {
            vi.mocked(getTrackStoreState).mockReturnValue({
                tracks: [
                    {
                        ...createTrack({ id: 't1', name: 'T1', kind: 'midi' }),
                        clips,
                    },
                ],
                selectedTrackId: null,
            });
        };

        const empty = { gapClosedClips: [], destinationOpenedClips: [] };

        // Each fixture puts a neighbor in the exact range that would shift if its bound guard were removed.
        setClips([makeClip('c1', 0, 4), makeClip('c2', 4, 8)]);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 0, newStartBeat: 8, clipDuration: 0 })
        ).toEqual(empty);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 4, newStartBeat: 8, clipDuration: -2 })
        ).toEqual(empty);

        setClips([makeClip('c1', -2, 2), makeClip('c2', 2, 6)]);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: -2, newStartBeat: 4, clipDuration: 4 })
        ).toEqual(empty);

        setClips([makeClip('c0', 0, 4), makeClip('c1', 4, 8)]);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 4, newStartBeat: -2, clipDuration: 4 })
        ).toEqual(empty);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: -Infinity, newStartBeat: 8, clipDuration: 4 })
        ).toEqual(empty);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: Infinity, newStartBeat: 0, clipDuration: 4 })
        ).toEqual(empty);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: Number.NaN, newStartBeat: 0, clipDuration: 4 })
        ).toEqual(empty);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 4, newStartBeat: 0, clipDuration: Infinity })
        ).toEqual(empty);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 4, newStartBeat: 0, clipDuration: Number.NaN })
        ).toEqual(empty);

        setClips([makeClip('c1', 0, 4), makeClip('c2', 4, 8)]);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 0, newStartBeat: Infinity, clipDuration: 4 })
        ).toEqual(empty);
        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 0, newStartBeat: Number.NaN, clipDuration: 4 })
        ).toEqual(empty);
    });

    it('returns null when the track store is not loaded', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        vi.mocked(getTrackStoreState).mockReturnValue(null);

        expect(
            planRippleMove({ trackId: 't1', clipId: 'c1', oldStartBeat: 0, newStartBeat: 2, clipDuration: 2 })
        ).toBeNull();
    });

    it('returns null when the target track cannot be found', () => {
        timelineEditingStoreMock.value = { rippleEditing: true };
        vi.mocked(getTrackStoreState).mockReturnValue({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'T1', kind: 'midi' }),
                    clips: [makeClip('c1', 0, 2)],
                },
            ],
            selectedTrackId: null,
        });

        expect(
            planRippleMove({ trackId: 'missing', clipId: 'c1', oldStartBeat: 0, newStartBeat: 2, clipDuration: 2 })
        ).toBeNull();
    });
});
