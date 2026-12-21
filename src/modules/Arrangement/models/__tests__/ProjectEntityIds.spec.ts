import { describe, expect, it } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { projectUsesEntityId } from '../ProjectEntityIds';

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
