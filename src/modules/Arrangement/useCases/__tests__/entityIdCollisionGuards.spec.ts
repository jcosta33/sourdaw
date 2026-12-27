import { beforeEach, describe, expect, it } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { defaultTrackState, trackStore, type Track } from '../../stores/trackStore';
import { addTrack } from '../addTrack';
import { addClip } from '../clip/addClip';
import { writeDeviceToProject } from '../device/addDevice';
import { duplicateTrack } from '../duplicateTrack';
import { createFolder } from '../folder/createFolder';
import { setTrackStoreState } from '../setTrackStoreState';

const heldByDevice = 'held-by-device';
const heldByClip = 'held-by-clip';
const heldByMidiFx = 'held-by-midi-fx';

function seed(tracks: readonly Track[]): void {
    setTrackStoreState({ ...defaultTrackState, tracks: [...tracks] });
}

function projectWithHeldIds(): Track {
    return TrackDummy.create({
        id: 'track-source',
        kind: 'audio',
        devices: [{ id: heldByDevice, name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
        clips: [ClipDummy.create({ id: heldByClip, trackId: 'track-source' })],
        midiFx: [
            {
                id: heldByMidiFx,
                type: 'arp',
                name: 'Arp',
                bypassed: false,
                parameterValues: {},
            },
        ],
    });
}

describe('project-wide entity id collision guards in creators', () => {
    beforeEach(() => {
        seed([]);
    });

    it('refuses an addClip id held by a device', () => {
        seed([projectWithHeldIds()]);
        const clip = addClip({
            id: heldByDevice,
            trackId: 'track-source',
            startBeat: 0,
            endBeat: 4,
            name: 'Clip',
            type: 'audio',
        });
        expect(clip).toBeNull();
        expect(trackStore.value?.tracks[0]?.clips.map((candidate) => candidate.id)).toEqual([heldByClip]);
    });

    it('accepts an unused addClip id', () => {
        seed([projectWithHeldIds()]);
        const clip = addClip({
            id: 'clip-unused',
            trackId: 'track-source',
            startBeat: 0,
            endBeat: 4,
            name: 'Clip',
            type: 'audio',
        });
        expect(clip?.id).toBe('clip-unused');
    });

    it('refuses a writeDeviceToProject id held by a clip', () => {
        seed([projectWithHeldIds()]);
        const device = writeDeviceToProject('track-source', 'builtin-eq', undefined, heldByClip);
        expect(device).toBeNull();
        expect(trackStore.value?.tracks[0]?.devices.map((candidate) => candidate.id)).toEqual([heldByDevice]);
    });

    it('refuses a createFolder track id held by a clip', () => {
        seed([projectWithHeldIds()]);
        const created = createFolder('Folder', heldByClip, {
            color: '#000000',
            initialAlternativeId: 'alt-new',
        });
        expect(created).toBe(false);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-source']);
    });

    it('refuses a createFolder initial alternative id held by a midi fx', () => {
        seed([projectWithHeldIds()]);
        const created = createFolder('Folder', 'folder-new', {
            color: '#000000',
            initialAlternativeId: heldByMidiFx,
        });
        expect(created).toBe(false);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-source']);
    });

    it('refuses a duplicateTrack target id held by another entity kind', () => {
        seed([projectWithHeldIds()]);
        const duplicated = duplicateTrack('track-source', { targetTrackId: heldByDevice });
        expect(duplicated).toBeNull();
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['track-source']);
    });

    it('refuses an addTrack id held by another entity kind', () => {
        seed([projectWithHeldIds()]);
        const track = addTrack({ id: heldByDevice, name: 'New', kind: 'audio' });
        expect(track).toBeNull();
        expect(trackStore.value?.tracks.map((candidate) => candidate.id)).toEqual(['track-source']);
    });

    it('accepts an unused addTrack id', () => {
        seed([projectWithHeldIds()]);
        const track = addTrack({ id: 'track-unused', name: 'New', kind: 'audio' });
        expect(track?.id).toBe('track-unused');
    });

    it('refuses addTrack when its own track, alternative and device ids repeat', () => {
        seed([]);

        expect(
            addTrack({ id: 'same-track-alt', initialAlternativeId: 'same-track-alt', name: 'New', kind: 'audio' })
        ).toBeNull();
        expect(
            addTrack({ id: 'same-track-device', initialDeviceId: 'same-track-device', name: 'New', kind: 'midi' })
        ).toBeNull();
        expect(
            addTrack({
                id: 'track-alt-device',
                initialAlternativeId: 'same-alt-device',
                initialDeviceId: 'same-alt-device',
                name: 'New',
                kind: 'midi',
            })
        ).toBeNull();
        expect(trackStore.value?.tracks).toEqual([]);
    });

    it('refuses createFolder whose folder id repeats its initial alternative id', () => {
        seed([]);
        const created = createFolder('Folder', 'same-folder', {
            color: '#000000',
            initialAlternativeId: 'same-folder',
        });
        expect(created).toBe(false);
        expect(trackStore.value?.tracks).toEqual([]);
    });
});
