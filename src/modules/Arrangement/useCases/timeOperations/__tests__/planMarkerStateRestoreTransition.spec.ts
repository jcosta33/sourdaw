import { describe, expect, it } from 'vitest';

import { type MarkerStoreState } from '../../../stores/markerStore';
import { planMarkerStateRestoreTransition } from '../planMarkerStateRestoreTransition';
import { timeOperationStateCodec } from '../timeOperationStateCodec';

function encode(state: MarkerStoreState) {
    const encoded = timeOperationStateCodec.encodeMarkerState(state);
    if (!encoded) {
        throw new Error('Expected valid marker state snapshot');
    }
    return encoded;
}

describe('planMarkerStateRestoreTransition', () => {
    it('preserves disjoint peer additions, edits, and removals when the plan does not change markers or sections', () => {
        const expected: MarkerStoreState = {
            markers: [{ id: 'm1', beat: 1, name: 'One', color: '#111' }],
            sections: [{ id: 's1', startBeat: 0, endBeat: 4, name: 'Intro', color: '#222' }],
        };
        const current: MarkerStoreState = {
            markers: [
                { id: 'm1', beat: 1, name: 'One edited', color: '#111' },
                { id: 'peer-m', beat: 3, name: 'Peer', color: '#333' },
            ],
            sections: [{ id: 'peer-s', startBeat: 8, endBeat: 12, name: 'Outro', color: '#444' }],
        };

        const planned = planMarkerStateRestoreTransition({
            capturedMarkerState: current,
            expectedMarkerSnapshot: encode(expected),
            replacementMarkerSnapshot: encode(expected),
        });

        expect(planned).not.toBeNull();
        expect(planned!.markerHasChanges).toBe(false);
        expect(planned!.replacementMarkerState).toBe(current);
        expect(planned!.capturedMarkerSnapshot).toEqual(encode(current));
        expect(planned!.replacementMarkerSnapshot).toEqual(encode(current));
    });

    it('uses exact-match fast path when live state equals expected snapshot', () => {
        const expected: MarkerStoreState = {
            markers: [
                { id: 'm1', beat: 1, name: 'One', color: '#111' },
                { id: 'm2', beat: 4, name: 'Two', color: '#222' },
            ],
            sections: [{ id: 's1', startBeat: 0, endBeat: 2, name: 'Verse (L)', color: '#333' }],
        };
        const replacement: MarkerStoreState = {
            markers: [
                { id: 'm2', beat: 8, name: 'Two', color: '#222' },
                { id: 'm1', beat: 1, name: 'One', color: '#111' },
            ],
            sections: [{ id: 's1', startBeat: 0, endBeat: 10, name: 'Verse', color: '#333' }],
        };

        const planned = planMarkerStateRestoreTransition({
            capturedMarkerState: expected,
            expectedMarkerSnapshot: encode(expected),
            replacementMarkerSnapshot: encode(replacement),
        });

        expect(planned).not.toBeNull();
        expect(planned!.markerHasChanges).toBe(true);
        expect(planned!.replacementMarkerState).toEqual(replacement);
        expect(planned!.replacementMarkerSnapshot).toEqual(encode(replacement));
    });

    it('merges added, removed, and modified markers and sections while preserving disjoint peer edits and deletions', () => {
        const expected: MarkerStoreState = {
            markers: [
                { id: 'm-untouched', beat: 1, name: 'Before', color: '#111' },
                { id: 'm-shifted', beat: 4, name: 'After', color: '#222' },
            ],
            sections: [
                { id: 's-left', startBeat: 0, endBeat: 2, name: 'Verse (L)', color: '#333' },
                { id: 's-right', startBeat: 2, endBeat: 6, name: 'Verse (R)', color: '#333' },
            ],
        };
        const replacement: MarkerStoreState = {
            markers: [
                { id: 'm-untouched', beat: 1, name: 'Before', color: '#111' },
                { id: 'm-deleted', beat: 4, name: 'Inside', color: '#444' },
                { id: 'm-shifted', beat: 8, name: 'After', color: '#222' },
            ],
            sections: [{ id: 's-left', startBeat: 0, endBeat: 10, name: 'Verse', color: '#333' }],
        };
        const current: MarkerStoreState = {
            markers: [
                { id: 'm-untouched', beat: 1, name: 'Before renamed', color: '#111' },
                { id: 'm-shifted', beat: 4, name: 'After', color: '#222' },
                { id: 'peer-m', beat: 0.5, name: 'Peer', color: '#555' },
            ],
            sections: [
                { id: 's-left', startBeat: 0, endBeat: 2, name: 'Verse (L)', color: '#333' },
                { id: 's-right', startBeat: 2, endBeat: 6, name: 'Verse (R)', color: '#333' },
                { id: 'peer-s', startBeat: 12, endBeat: 16, name: 'Outro', color: '#666' },
            ],
        };

        const planned = planMarkerStateRestoreTransition({
            capturedMarkerState: current,
            expectedMarkerSnapshot: encode(expected),
            replacementMarkerSnapshot: encode(replacement),
        });

        expect(planned).not.toBeNull();
        expect(planned!.markerHasChanges).toBe(true);
        expect(planned!.replacementMarkerState).toEqual({
            markers: [
                { id: 'm-untouched', beat: 1, name: 'Before renamed', color: '#111' },
                { id: 'm-deleted', beat: 4, name: 'Inside', color: '#444' },
                { id: 'm-shifted', beat: 8, name: 'After', color: '#222' },
                { id: 'peer-m', beat: 0.5, name: 'Peer', color: '#555' },
            ],
            sections: [
                { id: 's-left', startBeat: 0, endBeat: 10, name: 'Verse', color: '#333' },
                { id: 'peer-s', startBeat: 12, endBeat: 16, name: 'Outro', color: '#666' },
            ],
        });
    });

    it('preserves anchor list order for consecutive restored markers and split sections, and falls back when anchors are deleted', () => {
        const expected: MarkerStoreState = {
            markers: [{ id: 'm-anchor', beat: 10, name: 'Anchor', color: '#111' }],
            sections: [{ id: 's-left', startBeat: 0, endBeat: 2, name: 'Span (L)', color: '#222' }],
        };
        const replacement: MarkerStoreState = {
            markers: [
                { id: 'm-a', beat: 2, name: 'A', color: '#111' },
                { id: 'm-b', beat: 4, name: 'B', color: '#111' },
                { id: 'm-anchor', beat: 10, name: 'Anchor', color: '#111' },
            ],
            sections: [
                { id: 's-left', startBeat: 0, endBeat: 2, name: 'Span (L)', color: '#222' },
                { id: 's-right', startBeat: 2, endBeat: 6, name: 'Span (R)', color: '#222' },
            ],
        };
        // Peer deleted m-anchor and kept s-left plus added peer-s at end.
        const current: MarkerStoreState = {
            markers: [{ id: 'peer-m', beat: 20, name: 'Peer', color: '#333' }],
            sections: [
                { id: 's-left', startBeat: 0, endBeat: 2, name: 'Span (L)', color: '#222' },
                { id: 'peer-s', startBeat: 12, endBeat: 16, name: 'Peer Sec', color: '#444' },
            ],
        };

        const planned = planMarkerStateRestoreTransition({
            capturedMarkerState: current,
            expectedMarkerSnapshot: encode(expected),
            replacementMarkerSnapshot: encode(replacement),
        });

        expect(planned).not.toBeNull();
        expect(planned!.replacementMarkerState.markers.map((m) => m.id)).toEqual(['m-a', 'm-b', 'peer-m']);
        expect(planned!.replacementMarkerState.sections.map((s) => s.id)).toEqual(['s-left', 's-right', 'peer-s']);
    });

    it('supports symmetric undo -> redo -> undo round-trip preserving peer items', () => {
        const original: MarkerStoreState = {
            markers: [
                { id: 'm-before', beat: 1, name: 'Before', color: '#111' },
                { id: 'm-inside', beat: 4, name: 'Inside', color: '#222' },
                { id: 'm-after', beat: 8, name: 'After', color: '#333' },
            ],
            sections: [{ id: 's-span', startBeat: 0, endBeat: 10, name: 'Span', color: '#444' }],
        };
        const afterDelete: MarkerStoreState = {
            markers: [
                { id: 'm-before', beat: 1, name: 'Before', color: '#111' },
                { id: 'm-after', beat: 4, name: 'After', color: '#333' },
            ],
            sections: [
                { id: 's-span', startBeat: 0, endBeat: 2, name: 'Span (L)', color: '#444' },
                { id: 's-span-r', startBeat: 2, endBeat: 6, name: 'Span (R)', color: '#444' },
            ],
        };
        const peerMarker = { id: 'peer-m', beat: 0.5, name: 'Peer', color: '#555' };
        const liveAfterPeer: MarkerStoreState = {
            markers: [...afterDelete.markers, peerMarker],
            sections: afterDelete.sections,
        };

        const undone = planMarkerStateRestoreTransition({
            capturedMarkerState: liveAfterPeer,
            expectedMarkerSnapshot: encode(afterDelete),
            replacementMarkerSnapshot: encode(original),
        });
        expect(undone).not.toBeNull();
        expect(undone!.replacementMarkerState.markers).toEqual([...original.markers, peerMarker]);

        const redone = planMarkerStateRestoreTransition({
            capturedMarkerState: undone!.replacementMarkerState,
            expectedMarkerSnapshot: encode(original),
            replacementMarkerSnapshot: encode(afterDelete),
        });
        expect(redone).not.toBeNull();
        expect(redone!.replacementMarkerState.markers).toEqual([...afterDelete.markers, peerMarker]);
        expect(redone!.replacementMarkerState.sections).toEqual(afterDelete.sections);

        const undoneAgain = planMarkerStateRestoreTransition({
            capturedMarkerState: redone!.replacementMarkerState,
            expectedMarkerSnapshot: encode(afterDelete),
            replacementMarkerSnapshot: encode(original),
        });
        expect(undoneAgain).not.toBeNull();
        expect(undoneAgain!.replacementMarkerState.markers).toEqual([...original.markers, peerMarker]);
        expect(undoneAgain!.replacementMarkerState.sections).toEqual(original.sections);
    });

    it.each([
        {
            name: 'conflicting peer edit on a modified marker',
            current: {
                markers: [{ id: 'm1', beat: 4, name: 'Edited', color: '#111' }],
                sections: [],
            },
            expected: {
                markers: [{ id: 'm1', beat: 4, name: 'Original', color: '#111' }],
                sections: [],
            },
            replacement: {
                markers: [{ id: 'm1', beat: 8, name: 'Original', color: '#111' }],
                sections: [],
            },
        },
        {
            name: 'conflicting peer delete on a modified marker',
            current: {
                markers: [],
                sections: [],
            },
            expected: {
                markers: [{ id: 'm1', beat: 4, name: 'Original', color: '#111' }],
                sections: [],
            },
            replacement: {
                markers: [{ id: 'm1', beat: 8, name: 'Original', color: '#111' }],
                sections: [],
            },
        },
        {
            name: 'conflicting peer edit on a removed section',
            current: {
                markers: [],
                sections: [{ id: 's-right', startBeat: 2, endBeat: 6, name: 'Edited R', color: '#111' }],
            },
            expected: {
                markers: [],
                sections: [{ id: 's-right', startBeat: 2, endBeat: 6, name: 'Span (R)', color: '#111' }],
            },
            replacement: {
                markers: [],
                sections: [],
            },
        },
        {
            name: 'ID collision on an added marker',
            current: {
                markers: [{ id: 'm-new', beat: 99, name: 'Colliding', color: '#999' }],
                sections: [],
            },
            expected: {
                markers: [],
                sections: [],
            },
            replacement: {
                markers: [{ id: 'm-new', beat: 4, name: 'Restored', color: '#111' }],
                sections: [],
            },
        },
        {
            name: 'pure-reorder plan on a diverged list',
            current: {
                markers: [
                    { id: 'm1', beat: 1, name: 'One', color: '#111' },
                    { id: 'm2', beat: 2, name: 'Two', color: '#222' },
                    { id: 'peer', beat: 3, name: 'Peer', color: '#333' },
                ],
                sections: [],
            },
            expected: {
                markers: [
                    { id: 'm1', beat: 1, name: 'One', color: '#111' },
                    { id: 'm2', beat: 2, name: 'Two', color: '#222' },
                ],
                sections: [],
            },
            replacement: {
                markers: [
                    { id: 'm2', beat: 2, name: 'Two', color: '#222' },
                    { id: 'm1', beat: 1, name: 'One', color: '#111' },
                ],
                sections: [],
            },
        },
        {
            name: 'mixed reorder and entity edit plan on a diverged list',
            current: {
                markers: [
                    { id: 'm1', beat: 1, name: 'One', color: '#111' },
                    { id: 'm2', beat: 2, name: 'Two', color: '#222' },
                    { id: 'peer', beat: 3, name: 'Peer', color: '#333' },
                ],
                sections: [],
            },
            expected: {
                markers: [
                    { id: 'm1', beat: 1, name: 'One', color: '#111' },
                    { id: 'm2', beat: 2, name: 'Two', color: '#222' },
                ],
                sections: [],
            },
            replacement: {
                markers: [
                    { id: 'm2', beat: 6, name: 'Two', color: '#222' },
                    { id: 'm1', beat: 1, name: 'One', color: '#111' },
                ],
                sections: [],
            },
        },
    ])('refuses atomically on $name', ({ current, expected, replacement }) => {
        expect(
            planMarkerStateRestoreTransition({
                capturedMarkerState: current,
                expectedMarkerSnapshot: encode(expected),
                replacementMarkerSnapshot: encode(replacement),
            })
        ).toBeNull();
    });

    it('rejects null or malformed live marker state', () => {
        const valid: MarkerStoreState = { markers: [], sections: [] };
        expect(
            planMarkerStateRestoreTransition({
                capturedMarkerState: null,
                expectedMarkerSnapshot: encode(valid),
                replacementMarkerSnapshot: encode(valid),
            })
        ).toBeNull();

        expect(
            planMarkerStateRestoreTransition({
                capturedMarkerState: { markers: [{ id: '', beat: 1, name: 'Bad', color: '#000' }], sections: [] },
                expectedMarkerSnapshot: encode(valid),
                replacementMarkerSnapshot: encode(valid),
            })
        ).toBeNull();
    });
});
