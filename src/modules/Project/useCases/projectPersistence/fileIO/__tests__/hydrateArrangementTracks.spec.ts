import { describe, expect, it } from 'vitest';

import { type ProjectFreezeState } from '../../../../stores/arrangementStore';
import { hydrateArrangementTracks } from '../hydrateArrangementTracks';

function hydrate(track: { frozen?: boolean; frozenBufferId?: string; freezeState?: ProjectFreezeState }) {
    const [hydrated] = hydrateArrangementTracks([{ id: 't1', name: 'T', kind: 'audio', clips: [], ...track }]);
    if (!hydrated) {
        throw new Error('Expected one hydrated track');
    }
    return hydrated;
}

describe('hydrateArrangementTracks freeze state', () => {
    it('settles a project saved mid-render with no take to unfrozen', () => {
        const track = hydrate({ freezeState: { status: 'freezing', renderProgress: 0.6 } });

        expect(track.freezeState).toEqual({ status: 'unfrozen' });
        expect(track.frozen).toBe(false);
        expect(track.frozenBufferId).toBeUndefined();
    });

    it('settles a refresh saved mid-render to a stale take, keeping the take it was replacing', () => {
        const track = hydrate({
            frozen: true,
            frozenBufferId: 'old-take',
            freezeState: { status: 'freezing', freezeId: 'old-take', frozenBufferId: 'old-take', renderProgress: 0.2 },
        });

        expect(track.freezeState).toEqual({ status: 'stale', freezeId: 'old-take', frozenBufferId: 'old-take' });
        expect(track.frozen).toBe(true);
        expect(track.frozenBufferId).toBe('old-take');
    });

    it.each<ProjectFreezeState>([
        { status: 'unfrozen' },
        { status: 'frozen', freezeId: 'f', frozenBufferId: 'f' },
        { status: 'stale', freezeId: 'f', frozenBufferId: 'f' },
        { status: 'error', errorMessage: 'Render crashed' },
    ])('keeps a saved $status status as it was', (freezeState) => {
        expect(hydrate({ freezeState }).freezeState).toEqual(freezeState);
    });
});

describe('hydrateArrangementTracks row height', () => {
    it.each([
        { saved: 80, shown: 80 },
        { saved: 132, shown: 132 },
        { saved: undefined, shown: 80 },
    ])('opens a track saved with height $saved at $shown', ({ saved, shown }) => {
        const [track] = hydrateArrangementTracks([{ id: 't', name: 'T', kind: 'audio', clips: [], height: saved }]);

        expect(track?.height).toBe(shown);
    });
});

describe('hydrateArrangementTracks parent cycles', () => {
    it('hydrates two folders that name each other as parent to an acyclic hierarchy', () => {
        const hydrated = hydrateArrangementTracks([
            { id: 'a', name: 'A', kind: 'folder', clips: [], parentId: 'b' },
            { id: 'b', name: 'B', kind: 'folder', clips: [], parentId: 'a' },
        ]);

        expect(hydrated.map((track) => [track.id, track.parentId])).toEqual([
            ['a', null],
            ['b', 'a'],
        ]);
    });

    it('keeps a valid folder hierarchy as saved', () => {
        const hydrated = hydrateArrangementTracks([
            { id: 'folder', name: 'F', kind: 'folder', clips: [] },
            { id: 'child', name: 'C', kind: 'audio', clips: [], parentId: 'folder' },
        ]);

        expect(hydrated.map((track) => track.parentId)).toEqual([null, 'folder']);
    });
});

describe('hydrateArrangementTracks duplicate track ids', () => {
    it('deduplicates crossed-parent duplicate ids, breaks the cycle, preserves all tracks, and updates renamed clip trackIds', () => {
        const hydrated = hydrateArrangementTracks([
            { id: 'a', name: 'A1', kind: 'folder', clips: [], parentId: 'b' },
            { id: 'b', name: 'B1', kind: 'folder', clips: [], parentId: 'a' },
            {
                id: 'a',
                name: 'A2',
                kind: 'audio',
                parentId: 'missing',
                clips: [
                    {
                        id: 'clip-a2',
                        trackId: 'a',
                        name: 'A2 Clip',
                        startBeat: 0,
                        endBeat: 4,
                        type: 'audio',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '',
                        locked: false,
                        muted: false,
                    },
                ],
            },
            { id: 'b', name: 'B2', kind: 'audio', clips: [], parentId: null },
        ]);

        expect(hydrated).toHaveLength(4);
        const ids = hydrated.map((track) => track.id);
        expect(new Set(ids).size).toBe(4);
        expect(hydrated.map((track) => track.name)).toEqual(['A1', 'B1', 'A2', 'B2']);

        const [a1, b1, a2, b2] = hydrated;
        expect(a1?.id).toBe('a');
        expect(b1?.id).toBe('b');
        expect(a1?.parentId === null || b1?.parentId === null).toBe(true);
        expect(a2?.id).not.toBe('a');
        expect(a2?.clips[0]?.trackId).toBe(a2?.id);
        expect(a2?.activeAlternativeId).not.toBe(a1?.activeAlternativeId);
        expect(b2?.id).not.toBe('b');
    });

    it('remints colliding pre-populated alternatives and activeAlternativeId on duplicate input tracks', () => {
        const altClip = {
            id: 'clip-alt-a2',
            trackId: 'a',
            name: 'A2 Alt Clip',
            startBeat: 0,
            endBeat: 4,
            type: 'audio' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '',
            locked: false,
            muted: false,
        };
        const hydrated = hydrateArrangementTracks([
            {
                id: 'a',
                name: 'A1',
                kind: 'audio',
                clips: [],
                activeAlternativeId: 'a-alt-default',
                alternatives: [{ id: 'a-alt-default', name: 'Alternative 1', clips: [] }],
            },
            {
                id: 'a',
                name: 'A2',
                kind: 'audio',
                clips: [],
                activeAlternativeId: 'a-alt-default',
                alternatives: [{ id: 'a-alt-default', name: 'Alternative 1', clips: [altClip] }],
            },
        ]);

        const [first, second] = hydrated;
        expect(first?.id).toBe('a');
        expect(second?.id).toBe('a-dup-2');
        expect(new Set(hydrated.flatMap((track) => track.alternatives.map((alt) => alt.id))).size).toBe(2);
        expect(second?.activeAlternativeId).toBe(second?.alternatives[0]?.id);
        expect(second?.activeAlternativeId).not.toBe(first?.activeAlternativeId);
        expect(second?.alternatives[0]?.clips[0]?.trackId).toBe('a-dup-2');
    });

    it('keeps alternative ids unique when row 0 already owns the renamed duplicate default alternative id', () => {
        const hydrated = hydrateArrangementTracks([
            {
                id: 'a',
                name: 'A1',
                kind: 'audio',
                clips: [],
                activeAlternativeId: 'a-dup-2-alt-default',
                alternatives: [{ id: 'a-dup-2-alt-default', name: 'Alt 1', clips: [] }],
            },
            {
                id: 'a',
                name: 'A2',
                kind: 'audio',
                clips: [],
            },
        ]);

        const allAltIds = hydrated.flatMap((track) => track.alternatives.map((alt) => alt.id));
        expect(new Set(hydrated.map((track) => track.id)).size).toBe(2);
        expect(new Set(allAltIds).size).toBe(2);
        expect(new Set(hydrated.map((track) => track.activeAlternativeId)).size).toBe(2);
        for (const track of hydrated) {
            expect(track.alternatives.some((alt) => alt.id === track.activeAlternativeId)).toBe(true);
        }
    });

    it('keeps activeAlternativeId matching each track alternative when duplicate rows omit alternatives', () => {
        const hydrated = hydrateArrangementTracks([
            { id: 'a', name: 'A1', kind: 'audio', clips: [], activeAlternativeId: 'a-alt-default' },
            { id: 'a', name: 'A2', kind: 'audio', clips: [], activeAlternativeId: 'a-alt-default' },
        ]);

        const allAltIds = hydrated.flatMap((track) => track.alternatives.map((alt) => alt.id));
        expect(new Set(hydrated.map((track) => track.id)).size).toBe(2);
        expect(new Set(allAltIds).size).toBe(2);
        expect(new Set(hydrated.map((track) => track.activeAlternativeId)).size).toBe(2);
        for (const track of hydrated) {
            expect(track.activeAlternativeId).toBe(track.alternatives[0]?.id);
        }
    });
});
