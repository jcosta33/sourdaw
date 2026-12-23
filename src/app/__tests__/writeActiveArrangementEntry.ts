import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { markerStore, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { arrangementStore, type ArrangementStoreState } from '#/modules/Project/stores';
import { tempoMapStore, timeSignatureMapStore } from '#/modules/Transport/stores';

type ArrangementEntry = ArrangementStoreState['arrangements'][number];

function readLiveMidi(): ArrangementEntry['midi'] {
    const midi = midiStore.value;
    const entry: ArrangementEntry['midi'] = {
        notesByClipId: midi?.notesByClipId ?? {},
        ccByClipId: midi?.ccByClipId ?? {},
        pitchBendByClipId: midi?.pitchBendByClipId ?? {},
    };
    if (midi?.noteCoordinateFormat === 'clip-relative') {
        entry.noteCoordinateFormat = midi.noteCoordinateFormat;
    }
    return entry;
}

/**
 * The arrangement write a Save makes, for specs that simulate one: the active arrangement's entry is
 * rewritten from the live stores and flushed. Specs may not import Project's `takeSnapshot`, so this
 * restates it; `Project/useCases/arrangement/__tests__/writeActiveArrangementEntry.spec.ts` holds the
 * two equal.
 */
export function writeActiveArrangementEntry(): void {
    const state = arrangementStore.value;
    const active = state?.arrangements.find((row) => row.id === state.activeArrangementId);
    if (!state || !active) {
        throw new Error('A simulated Save requires an active arrangement');
    }
    const tracks = trackStore.value;
    const entry: ArrangementEntry = {
        id: active.id,
        name: active.name,
        tracks: { tracks: tracks?.tracks ?? [], selectedTrackId: tracks?.selectedTrackId ?? null },
        automation: automationStore.value ?? { lanes: [] },
        midi: readLiveMidi(),
        tempoMap: tempoMapStore.value ?? undefined,
        timeSignatureMap: timeSignatureMapStore.value ?? undefined,
        markers: markerStore.value ?? undefined,
        takeLanes: takeLaneStore.value ?? undefined,
    };
    arrangementStore.set({
        ...state,
        arrangements: state.arrangements.map((row) => (row === active ? entry : row)),
    });
    flushAutomergeStorageWrites();
}
