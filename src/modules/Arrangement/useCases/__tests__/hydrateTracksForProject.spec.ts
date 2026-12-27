import { afterEach, describe, expect, it } from 'vitest';

import { trackStore } from '../../stores/trackStore';
import { hydrateTracksForProject } from '../hydrateTracksForProject';

describe('hydrateTracksForProject', () => {
    afterEach(() => {
        trackStore.set({ tracks: [], selectedTrackId: null });
    });

    it('deduplicates duplicate track ids, generates distinct default alternatives, and breaks parent cycles on hydration', () => {
        hydrateTracksForProject({
            tracks: [
                { id: 'a', name: 'A1', kind: 'folder', parentId: 'b' },
                { id: 'b', name: 'B1', kind: 'folder', parentId: 'a' },
                { id: 'a', name: 'A2', kind: 'audio', parentId: 'missing' },
                { id: 'b', name: 'B2', kind: 'audio', parentId: null },
            ],
        });

        const tracks = trackStore.value?.tracks ?? [];
        expect(tracks).toHaveLength(4);
        expect(new Set(tracks.map((track) => track.id)).size).toBe(4);
        expect(new Set(tracks.map((track) => track.activeAlternativeId)).size).toBe(4);
        expect(tracks.map((track) => track.name)).toEqual(['A1', 'B1', 'A2', 'B2']);
        expect(tracks[0]?.parentId === null || tracks[1]?.parentId === null).toBe(true);
        expect(trackStore.value?.selectedTrackId).toBeNull();
    });

    it('remints colliding pre-populated alternatives and activeAlternativeId on duplicate input tracks', () => {
        hydrateTracksForProject({
            tracks: [
                {
                    id: 'a',
                    name: 'A1',
                    kind: 'audio',
                    activeAlternativeId: 'a-alt-default',
                    alternatives: [{ id: 'a-alt-default', name: 'Alternative 1', clips: [] }],
                },
                {
                    id: 'a',
                    name: 'A2',
                    kind: 'audio',
                    activeAlternativeId: 'a-alt-default',
                    alternatives: [{ id: 'a-alt-default', name: 'Alternative 1', clips: [] }],
                },
            ],
        });

        const tracks = trackStore.value?.tracks ?? [];
        const [first, second] = tracks;
        expect(first?.id).toBe('a');
        expect(second?.id).toBe('a-dup-2');
        expect(new Set(tracks.flatMap((track) => track.alternatives.map((alt) => alt.id))).size).toBe(2);
        expect(second?.activeAlternativeId).toBe(second?.alternatives[0]?.id);
        expect(second?.activeAlternativeId).not.toBe(first?.activeAlternativeId);
    });

    it('keeps alternative ids unique when row 0 already owns the renamed duplicate default alternative id', () => {
        hydrateTracksForProject({
            tracks: [
                {
                    id: 'a',
                    name: 'A1',
                    kind: 'audio',
                    activeAlternativeId: 'a-dup-2-alt-default',
                    alternatives: [{ id: 'a-dup-2-alt-default', name: 'Alt 1', clips: [] }],
                },
                {
                    id: 'a',
                    name: 'A2',
                    kind: 'audio',
                },
            ],
        });

        const tracks = trackStore.value?.tracks ?? [];
        const allAltIds = tracks.flatMap((track) => track.alternatives.map((alt) => alt.id));
        expect(new Set(tracks.map((track) => track.id)).size).toBe(2);
        expect(new Set(allAltIds).size).toBe(2);
        expect(new Set(tracks.map((track) => track.activeAlternativeId)).size).toBe(2);
        for (const track of tracks) {
            expect(track.alternatives.some((alt) => alt.id === track.activeAlternativeId)).toBe(true);
        }
    });

    it('keeps activeAlternativeId matching each track alternative when duplicate rows omit alternatives', () => {
        hydrateTracksForProject({
            tracks: [
                { id: 'a', name: 'A1', kind: 'audio', activeAlternativeId: 'a-alt-default' },
                { id: 'a', name: 'A2', kind: 'audio', activeAlternativeId: 'a-alt-default' },
            ],
        });

        const tracks = trackStore.value?.tracks ?? [];
        const allAltIds = tracks.flatMap((track) => track.alternatives.map((alt) => alt.id));
        expect(new Set(tracks.map((track) => track.id)).size).toBe(2);
        expect(new Set(allAltIds).size).toBe(2);
        expect(new Set(tracks.map((track) => track.activeAlternativeId)).size).toBe(2);
        for (const track of tracks) {
            expect(track.activeAlternativeId).toBe(track.alternatives[0]?.id);
        }
    });

    it('deterministically deduplicates duplicate held clip ids across hydrated tracks', () => {
        const clipBase = {
            name: 'Shared Clip',
            startBeat: 0,
            endBeat: 4,
            type: 'audio' as const,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ff0000',
            locked: false,
            muted: false,
        };
        hydrateTracksForProject({
            tracks: [
                { id: 'perc', name: 'Perc', kind: 'audio', clips: [{ ...clipBase, id: 'clip-1', trackId: 'perc' }] },
                { id: 'loops', name: 'Loops', kind: 'audio', clips: [{ ...clipBase, id: 'clip-1', trackId: 'loops' }] },
            ],
        });

        const tracks = trackStore.value?.tracks ?? [];
        expect(tracks.find((track) => track.id === 'perc')?.clips).toEqual([]);
        expect(tracks.find((track) => track.id === 'loops')?.clips.map((clip) => clip.id)).toEqual(['clip-1']);
    });
});
