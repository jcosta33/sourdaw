import { describe, expect, it } from 'vitest';

import { getLoopStationTracks } from '../getLoopStationTracks';

import type { LoopLayer, LoopSlot } from '../../stores/loopStationStore';

const layer: LoopLayer = { id: 'layer', layerIndex: 0, recordedAt: '', muted: false, volume: 1 };

const tracks = [
    { id: 'keys', kind: 'midi' },
    { id: 'drums', kind: 'audio' },
    { id: 'bus', kind: 'bus' },
    { id: 'vocals', kind: 'audio' },
    { id: 'master', kind: 'master' },
];

function columns(slots: readonly Pick<LoopSlot, 'trackId' | 'layers' | 'state'>[]): string[] {
    return getLoopStationTracks(tracks, slots).map(({ id }) => id);
}

describe('getLoopStationTracks', () => {
    it('lists only the audio tracks while no other track holds a loop', () => {
        expect(columns([{ trackId: 'keys', layers: [], state: 'empty' }])).toEqual(['drums', 'vocals']);
    });

    it('appends the other tracks holding a loop, in track order, after the audio tracks', () => {
        const slots = [
            { trackId: 'bus', layers: [layer], state: 'stopped' as const },
            { trackId: 'keys', layers: [layer], state: 'playing' as const },
        ];

        expect(columns(slots)).toEqual(['drums', 'vocals', 'keys', 'bus']);
    });

    it('counts a first pass still recording as a loop', () => {
        expect(columns([{ trackId: 'keys', layers: [], state: 'recording' }])).toEqual(['drums', 'vocals', 'keys']);
    });
});
