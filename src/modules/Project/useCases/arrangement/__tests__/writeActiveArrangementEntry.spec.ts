import { afterEach, describe, expect, it, vi } from 'vitest';

import { writeActiveArrangementEntry } from '#/app/__tests__/writeActiveArrangementEntry';
import { defaultTrackState, markerStore, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';

import { arrangementStore, type ArrangementStoreState } from '../../../stores/arrangementStore';
import { takeSnapshot } from '../takeSnapshot';

type ArrangementEntry = ArrangementStoreState['arrangements'][number];

function storedEntry(id: string, name: string): ArrangementEntry {
    return {
        id,
        name,
        tracks: { tracks: [], selectedTrackId: null },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
    };
}

/** Every section a snapshot carries, plus the view state it must leave behind. */
function populateLiveStores(): void {
    const track = createTrack({ id: 'track-1', name: 'Kick', kind: 'audio' });
    trackStore.set({ ...defaultTrackState, tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    automationStore.set({ lanes: [] });
    midiStore.set({
        probabilitySeed: 0xdecafbad,
        notesByClipId: { 'clip-1': [] },
        ccByClipId: { 'clip-1': [] },
        pitchBendByClipId: { 'clip-1': [] },
        noteCoordinateFormat: 'clip-relative',
    });
    tempoMapStore.set({ changes: [{ id: 'tempo-1', beat: 0, tempo: 140, curve: 'instant' }] });
    timeSignatureMapStore.set({ changes: [{ id: 'sig-1', beat: 0, numerator: 3, denominator: 4 }] });
    markerStore.set({ markers: [{ id: 'marker-1', beat: 4, name: 'Verse', color: '#ffffff' }], sections: [] });
    takeLaneStore.set({ lanes: [] });
}

describe('writeActiveArrangementEntry', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('writes what takeSnapshot returns into the active entry and leaves the others', () => {
        const other = storedEntry('other', 'Other');
        arrangementStore.set({
            activeArrangementId: 'live',
            arrangements: [other, storedEntry('live', 'Live')],
        });
        populateLiveStores();
        const expected = takeSnapshot('live', 'Live');
        const write = vi.spyOn(arrangementStore, 'set');

        writeActiveArrangementEntry();

        expect(expected.tracks.tracks).toHaveLength(1);
        expect(expected.tempoMap).toBeDefined();
        expect(expected.timeSignatureMap).toBeDefined();
        expect(expected.markers).toBeDefined();
        expect(expected.takeLanes).toBeDefined();
        expect(expected.midi.noteCoordinateFormat).toBe('clip-relative');
        expect(write).toHaveBeenCalledOnce();
        const written = write.mock.calls[0]?.[0];
        expect(written?.arrangements[1]).toStrictEqual(expected);
        expect(written?.arrangements[0]).toEqual(other);
        expect(written?.activeArrangementId).toBe('live');
    });
});
