import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { normalizeTrack } from '../../models/Track';
import { trackStore } from '../../stores/trackStore';
import { restoreTrackSnapshot } from '../restoreTrackSnapshot';

function reset_track_store(): void {
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
}

describe('restoreTrackSnapshot', () => {
    beforeEach(() => {
        reset_track_store();
    });

    afterEach(() => {
        reset_track_store();
    });

    it('normalizes valid tracks, drops malformed rows, and clears a selection for a dropped track', () => {
        restoreTrackSnapshot({
            tracks: [
                'not-a-track',
                { id: 'dropped-track', name: 'Dropped Track', kind: 'not-a-kind' },
                {
                    id: 'valid-track',
                    name: 'Valid Track',
                    kind: 'audio',
                    clips: 'not-an-array',
                    gain: 'not-a-number',
                },
            ],
            selectedTrackId: 'dropped-track',
            ghostClips: [{ id: 'snapshot-ghost' }],
        });

        expect(trackStore.value).toEqual({
            tracks: [normalizeTrack({ id: 'valid-track', name: 'Valid Track', kind: 'audio' })],
            selectedTrackId: null,
        });
    });

    it('keeps a selected track only when it survives normalization', () => {
        restoreTrackSnapshot({
            tracks: [{ id: 'selected-track', name: 'Selected Track', kind: 'midi' }],
            selectedTrackId: 'selected-track',
        });

        expect(trackStore.value).toEqual({
            tracks: [normalizeTrack({ id: 'selected-track', name: 'Selected Track', kind: 'midi' })],
            selectedTrackId: 'selected-track',
        });
    });

    it('preserves freezing status and progress on the generic restore path', () => {
        restoreTrackSnapshot({
            tracks: [
                {
                    id: 'running-track',
                    name: 'Running Track',
                    kind: 'audio',
                    frozen: false,
                    freezeState: { status: 'freezing', freezeId: 'active-freeze', renderProgress: 0.5 },
                },
            ],
            selectedTrackId: 'running-track',
        });

        expect(trackStore.value?.tracks[0]?.freezeState).toEqual({
            status: 'freezing',
            freezeId: 'active-freeze',
            renderProgress: 0.5,
        });
    });

    it('breaks a parent cycle in a saved arrangement as it becomes the live tracks, keeping every track', () => {
        restoreTrackSnapshot({
            tracks: [
                { id: 'folder-b', name: 'B', kind: 'folder', parentId: 'folder-a' },
                { id: 'folder-a', name: 'A', kind: 'folder', parentId: 'folder-b' },
            ],
            selectedTrackId: null,
        });

        expect(trackStore.value?.tracks.map((track) => [track.id, track.parentId])).toEqual([
            ['folder-b', 'folder-a'],
            ['folder-a', null],
        ]);
    });

    it('clears invalid MIDI routes and keeps structurally valid ones', () => {
        restoreTrackSnapshot({
            tracks: [
                { id: 'dangling', name: 'Dangling', kind: 'midi', midiOutputTrackId: 'missing' },
                { id: 'audio-source', name: 'Audio Source', kind: 'audio', midiOutputTrackId: 'valid-dest' },
                { id: 'valid-source', name: 'Valid Source', kind: 'midi', midiOutputTrackId: 'valid-dest' },
                { id: 'valid-dest', name: 'Valid Dest', kind: 'midi' },
            ],
            selectedTrackId: null,
        });

        expect(trackStore.value?.tracks.map((track) => [track.id, track.midiOutputTrackId])).toEqual([
            ['dangling', null],
            ['audio-source', null],
            ['valid-source', 'valid-dest'],
            ['valid-dest', null],
        ]);
    });

    it('clears invalid MIDI routes on the version-restore path', () => {
        restoreTrackSnapshot(
            {
                tracks: [
                    { id: 'cycle-a', name: 'Cycle A', kind: 'midi', midiOutputTrackId: 'cycle-b' },
                    { id: 'cycle-b', name: 'Cycle B', kind: 'midi', midiOutputTrackId: 'cycle-a' },
                ],
                selectedTrackId: null,
            },
            { settleInterruptedFreezes: true }
        );

        expect(trackStore.value?.tracks.map((track) => [track.id, track.midiOutputTrackId])).toEqual([
            ['cycle-a', null],
            ['cycle-b', null],
        ]);
    });
});
