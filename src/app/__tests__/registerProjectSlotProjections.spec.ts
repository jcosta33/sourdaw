/**
 * The drum preview source port answers with the arrangement and MIDI reads the
 * composition root supplies, and nothing before that registration.
 *
 * Every case loads a fresh module graph, because the port holds its
 * registration in module state for the life of the realm.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

async function loadFreshModules() {
    vi.resetModules();
    const [crdtDocument, midi, arrangementStores, midiStores, app] = await Promise.all([
        import('#/modules/CrdtDocument/useCases'),
        import('#/modules/MIDI/useCases'),
        import('#/modules/Arrangement/stores'),
        import('#/modules/MIDI/stores'),
        import('../registerProjectSlotProjections'),
    ]);
    return { crdtDocument, midi, arrangementStores, midiStores, app };
}

let modules: Awaited<ReturnType<typeof loadFreshModules>>;

// The first load transforms many whole module barrels, which can outlast the
// default hook timeout on a cold cache; each later fresh load reuses that work.
const WARM_UP_TIMEOUT_MS = 60_000;

beforeAll(async () => {
    await loadFreshModules();
}, WARM_UP_TIMEOUT_MS);

beforeEach(async () => {
    modules = await loadFreshModules();
});

describe('registerProjectSlotProjections', () => {
    it('leaves the drum preview source unread before registration and names its registrar', () => {
        expect(() => modules.crdtDocument.drumPreviewSourcePort.requireReader()).toThrow(
            'call registerProjectSlotProjections() from #/app/registerProjectSlotProjections'
        );
    });

    it('fills the drum preview source with the live track and MIDI reads and the MIDI candidate projector', () => {
        const { crdtDocument, midi, arrangementStores, midiStores, app } = modules;
        const { tracks } = arrangementStores.sanitizeTrackSnapshot({
            tracks: [{ id: 'drum-track', name: 'Drums', kind: 'midi' }],
        });
        const notesByClipId = { 'drum-clip': [] };

        app.registerProjectSlotProjections();
        const reader = crdtDocument.drumPreviewSourcePort.requireReader();
        // Seeded after registration, so only reads that reach the live stores return these values.
        arrangementStores.trackStore.set({ ...arrangementStores.defaultTrackState, tracks });
        midiStores.midiStore.set({ ...midiStores.defaultMidiStoreState, notesByClipId });

        expect(tracks.map((track) => track.id)).toEqual(['drum-track']);
        expect(reader.projectCandidateNotes).toBe(midi.projectDrumPreviewCandidateNotes);
        expect(reader.readTracks()).toEqual(tracks);
        expect(reader.readMidiState()?.notesByClipId).toEqual(notesByClipId);
    });
});
