import { describe, expect, it } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { trackEntityIds, trackUsesEntityId } from '../TrackUsesEntityId';

const track = TrackDummy.create({
    id: 'id-track',
    devices: [{ id: 'id-device', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
    midiFx: [{ id: 'id-midi-fx', type: 'arp', name: 'Arp', bypassed: false, parameterValues: {} }],
    clips: [ClipDummy.create({ id: 'id-clip', trackId: 'id-track' })],
    activeAlternativeId: 'alt-live',
    alternatives: [
        { id: 'alt-live', name: 'Active', clips: [ClipDummy.create({ id: 'id-active-clip', trackId: 'id-track' })] },
        {
            id: 'id-alternative',
            name: 'Inactive',
            clips: [ClipDummy.create({ id: 'id-alternative-clip', trackId: 'id-track' })],
        },
    ],
});

describe('trackUsesEntityId', () => {
    it.each([
        ['track', 'id-track'],
        ['device', 'id-device'],
        ['midi fx', 'id-midi-fx'],
        ['clip', 'id-clip'],
        ['alternative', 'id-alternative'],
        ['inactive alternative clip', 'id-alternative-clip'],
    ])('recognises an id held by a %s', (_kind, id) => {
        expect(trackUsesEntityId(track, id)).toBe(true);
    });

    it("does not count the active alternative's stored clip snapshot", () => {
        expect(trackUsesEntityId(track, 'id-active-clip')).toBe(false);
    });

    it('does not claim an unused id', () => {
        expect(trackUsesEntityId(track, 'unused-id')).toBe(false);
    });

    it('lists every entity id the track contributes', () => {
        expect(trackEntityIds(track)).toEqual([
            'id-track',
            'id-midi-fx',
            'id-device',
            'id-clip',
            'id-alternative-clip',
            'alt-live',
            'id-alternative',
        ]);
    });
});
