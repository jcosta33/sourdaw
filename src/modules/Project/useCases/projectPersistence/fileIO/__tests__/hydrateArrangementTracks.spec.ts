import { describe, expect, it } from 'vitest';

import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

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

describe('hydrateArrangementTracks legacy MIDI output routes', () => {
    function hydrated_with_routes(
        tracks: Array<{ id: string; midiOutputTrackId?: string | null; kind?: 'midi' | 'audio'; disabled?: boolean }>
    ) {
        return hydrateArrangementTracks(
            tracks.map((track) => ({
                name: track.id,
                kind: track.kind ?? 'midi',
                clips: [],
                ...track,
            }))
        );
    }

    it('clears a route to a destination deleted before removal reconciled MIDI routes', () => {
        const hydrated = hydrated_with_routes([{ id: 'source', midiOutputTrackId: 'deleted' }]);
        const source = hydrated.find((track) => track.id === 'source')!;

        expect(source.midiOutputTrackId).toBeNull();
        expect(resolveMidiOutputDestinationTrack(hydrated, source)).toBe(source);
    });

    it('clears cyclic routes left by the old selector while keeping the valid tail route', () => {
        const hydrated = hydrated_with_routes([
            { id: 'a', midiOutputTrackId: 'b' },
            { id: 'b', midiOutputTrackId: 'a' },
            { id: 'tail', midiOutputTrackId: 'a' },
            { id: 'source', midiOutputTrackId: 'dest' },
            { id: 'dest' },
        ]);

        expect(Object.fromEntries(hydrated.map((track) => [track.id, track.midiOutputTrackId]))).toEqual({
            a: null,
            b: null,
            tail: null,
            source: 'dest',
            dest: null,
        });
        const source = hydrated.find((track) => track.id === 'source')!;
        expect(resolveMidiOutputDestinationTrack(hydrated, source)?.id).toBe('dest');
    });

    it('clears routes to non-MIDI destinations and preserves a valid route to a disabled destination', () => {
        const hydrated = hydrated_with_routes([
            { id: 'to-audio', midiOutputTrackId: 'audio' },
            { id: 'audio', kind: 'audio' },
            { id: 'to-disabled', midiOutputTrackId: 'disabled-midi' },
            { id: 'disabled-midi', disabled: true },
        ]);

        expect(hydrated.find((track) => track.id === 'to-audio')?.midiOutputTrackId).toBeNull();
        expect(hydrated.find((track) => track.id === 'to-disabled')?.midiOutputTrackId).toBe('disabled-midi');
    });
});
