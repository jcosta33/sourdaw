import { describe, expect, it } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { hasRepeatedEntityId, projectEntityIdsCollide, projectUsesEntityId } from '../ProjectEntityIds';

describe('projectUsesEntityId', () => {
    const track = TrackDummy.create({
        id: 'id-track',
        clips: [ClipDummy.create({ id: 'id-clip', trackId: 'id-track' })],
    });
    const ghost = ClipDummy.create({ id: 'id-ghost', trackId: 'ghost-track' });

    it('sees ids held by a track or by a ghost clip', () => {
        expect(projectUsesEntityId({ tracks: [track] }, 'id-track')).toBe(true);
        expect(projectUsesEntityId({ tracks: [track] }, 'id-clip')).toBe(true);
        expect(projectUsesEntityId({ tracks: [track], ghostClips: [ghost] }, 'id-ghost')).toBe(true);
    });

    it('does not claim an unused id', () => {
        expect(projectUsesEntityId({ tracks: [track], ghostClips: [ghost] }, 'unused-id')).toBe(false);
    });

    it('never treats an empty id as free', () => {
        expect(projectUsesEntityId({ tracks: [] }, '')).toBe(true);
    });
});

describe('projectEntityIdsCollide', () => {
    const state = { tracks: [] };

    it('accepts one list of distinct unused ids', () => {
        expect(projectEntityIdsCollide(state, ['id-a', 'id-b'])).toBe(false);
    });

    it('rejects an id repeated earlier in the same list', () => {
        expect(projectEntityIdsCollide(state, ['id-a', 'id-b', 'id-a'])).toBe(true);
    });

    it('rejects an id the project already holds', () => {
        const track = TrackDummy.create({
            id: 'id-track',
            clips: [ClipDummy.create({ id: 'id-clip', trackId: 'id-track' })],
        });
        expect(projectEntityIdsCollide({ tracks: [track] }, ['fresh', 'id-clip'])).toBe(true);
    });
});

describe('hasRepeatedEntityId', () => {
    it('accepts distinct ids and rejects an id repeated earlier in the list', () => {
        expect(hasRepeatedEntityId(['id-a', 'id-b'])).toBe(false);
        expect(hasRepeatedEntityId(['id-a', 'id-b', 'id-a'])).toBe(true);
    });
});
