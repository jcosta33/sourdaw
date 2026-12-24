import { hydrateMidiProjectState } from '#/modules/MIDI/useCases';

import { type ProjectMidi, type ProjectTempoMap, type ProjectTimeSignatureMap } from '../../../models/ProjectData';
import { type ArrangementSnapshot, arrangementStore, defaultArrangementId } from '../../../stores/arrangementStore';
import { loadSnapshot } from '../../arrangement/loadSnapshot';
import { hydrateArrangementTracks } from '../fileIO/hydrateArrangementTracks';
import { hydrateProjectMidi } from '../fileIO/hydrateProjectMidi';

import { applyLegacyVcaGroupMigration } from './applyLegacyVcaGroupMigration';
import {
    type HydratableArrangementSnapshot,
    type HydratableProjectData,
    type HydratableProjectTrack,
} from './isHydratableProjectData';
import { resolveActiveArrangementSnapshot } from './resolveActiveArrangementSnapshot';

type HydrateMidiWithInlineNotesInput = {
    midi: ProjectMidi | undefined;
    tracks: readonly HydratableProjectTrack[];
};

type HydrateMidiWithInlineNotesOutput = ArrangementSnapshot['midi'];

function hydrateInlineMidiNotes(notes: ProjectMidi['notesByClipId'][string]): ProjectMidi['notesByClipId'][string] {
    return notes.map((note) => {
        const hydrated = {
            ...note,
            probability: note.probability ?? 100,
        };
        if (note.expression) {
            hydrated.expression = structuredClone(note.expression);
        }
        return hydrated;
    });
}

function hydrateTempoMap(tempoMap: ProjectTempoMap | undefined): ArrangementSnapshot['tempoMap'] {
    if (!tempoMap) {
        return undefined;
    }
    return {
        changes: tempoMap.changes.map((change, index) => ({
            id: change.id ?? `tempo-${index}-${change.beat}`,
            beat: change.beat,
            tempo: change.tempo,
            curve: change.curve ?? 'instant',
        })),
    };
}

function hydrateTimeSignatureMap(
    timeSignatureMap: ProjectTimeSignatureMap | undefined
): ArrangementSnapshot['timeSignatureMap'] {
    if (!timeSignatureMap) {
        return undefined;
    }
    return {
        changes: timeSignatureMap.changes.map((change, index) => ({
            id: change.id ?? `time-signature-${index}-${change.beat}`,
            beat: change.beat,
            numerator: change.numerator,
            denominator: change.denominator,
        })),
    };
}

function hydrateMidiWithInlineNotes({
    midi,
    tracks,
}: HydrateMidiWithInlineNotesInput): HydrateMidiWithInlineNotesOutput {
    const hydratedMidi = midi ? hydrateProjectMidi(midi) : { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} };
    const arrangementMidi: HydrateMidiWithInlineNotesOutput = {
        notesByClipId: hydratedMidi.notesByClipId,
        ccByClipId: hydratedMidi.ccByClipId,
        pitchBendByClipId: hydratedMidi.pitchBendByClipId,
    };
    // The source block's coordinate stamp rides along, so the snapshot
    // restores a stamped store instead of re-arming the migration.
    if (midi?.noteCoordinateFormat !== undefined) {
        arrangementMidi.noteCoordinateFormat = midi.noteCoordinateFormat;
    }

    for (const track of tracks) {
        const clips = [...track.clips, ...(track.alternatives ?? []).flatMap((alternative) => alternative.clips)];
        for (const clip of clips) {
            if (!arrangementMidi.notesByClipId[clip.id] && clip.notes && clip.notes.length > 0) {
                arrangementMidi.notesByClipId[clip.id] = hydrateInlineMidiNotes(clip.notes);
            }
        }
    }

    return arrangementMidi;
}

type HydrateSavedArrangementInput = {
    data: HydratableProjectData;
    snapshot: HydratableArrangementSnapshot;
};

function hydrateSavedArrangement({ data, snapshot }: HydrateSavedArrangementInput): ArrangementSnapshot {
    const useActiveFallback = snapshot.id === resolveActiveArrangementSnapshot(data)?.id;
    const serializedTracks = snapshot.tracks?.tracks ?? (useActiveFallback ? data.arrangement.tracks : []);
    const midi = snapshot.midi ?? (useActiveFallback ? data.midi : undefined);

    return {
        id: snapshot.id,
        name: snapshot.name,
        tracks: {
            tracks: hydrateArrangementTracks(serializedTracks),
            selectedTrackId: snapshot.tracks?.selectedTrackId ?? null,
        },
        automation: snapshot.automation ?? (useActiveFallback ? data.automation : undefined) ?? { lanes: [] },
        midi: hydrateMidiWithInlineNotes({
            midi,
            tracks: serializedTracks,
        }),
        tempoMap: snapshot.tempoMap ?? (useActiveFallback ? hydrateTempoMap(data.tempoMap) : undefined),
        timeSignatureMap:
            snapshot.timeSignatureMap ??
            (useActiveFallback ? hydrateTimeSignatureMap(data.timeSignatureMap) : undefined),
        markers: snapshot.markers ?? (useActiveFallback ? { markers: data.markers ?? [], sections: [] } : undefined),
        takeLanes: snapshot.takeLanes ?? (useActiveFallback ? data.takeLanes : undefined),
    };
}

type HydrateArrangementStoreFromProjectDataInput = {
    data: HydratableProjectData;
    preserveSavedArrangements?: boolean;
};

function publishArrangementState(
    arrangements: ArrangementSnapshot[],
    activeArrangementId: string,
    vcaTracksMigrated: boolean
): void {
    if (vcaTracksMigrated) {
        arrangementStore.set({ arrangements, activeArrangementId, vcaTracksMigrated: true });
        return;
    }
    arrangementStore.set({ arrangements, activeArrangementId });
}

export function hydrateArrangementStoreFromProjectData({
    data,
    preserveSavedArrangements = false,
}: HydrateArrangementStoreFromProjectDataInput): void {
    const { data: migratedData, migrated } = applyLegacyVcaGroupMigration(data);
    const vcaTracksMigrated = migrated || migratedData.vcaTracksMigrated === true;
    let projectMidi: ReturnType<typeof hydrateProjectMidi> = {
        notesByClipId: {},
        ccByClipId: {},
        pitchBendByClipId: {},
    };
    if (migratedData.midi) {
        projectMidi = hydrateProjectMidi(migratedData.midi);
    }

    hydrateMidiProjectState(projectMidi);

    if (preserveSavedArrangements && migratedData.arrangements && migratedData.arrangements.length > 0) {
        const arrangements = migratedData.arrangements.map((snapshot) =>
            hydrateSavedArrangement({ data: migratedData, snapshot })
        );
        const fallbackArrangement = arrangements[0];
        if (fallbackArrangement) {
            const effectiveActiveArrangementId = resolveActiveArrangementSnapshot(migratedData)?.id;
            const activeArrangement =
                arrangements.find((snapshot) => snapshot.id === effectiveActiveArrangementId) ?? fallbackArrangement;
            publishArrangementState(arrangements, activeArrangement.id, vcaTracksMigrated);
            loadSnapshot(activeArrangement);
            return;
        }
    }

    const arrangementMidi = hydrateMidiWithInlineNotes({
        midi: migratedData.midi,
        tracks: migratedData.arrangement.tracks,
    });

    const arrangement: ArrangementSnapshot = {
        id: defaultArrangementId,
        name: 'Arrangement 1',
        tracks: {
            tracks: hydrateArrangementTracks(migratedData.arrangement.tracks),
            selectedTrackId: null,
        },
        automation: migratedData.automation ?? { lanes: [] },
        midi: arrangementMidi,
        tempoMap: hydrateTempoMap(migratedData.tempoMap),
        timeSignatureMap: hydrateTimeSignatureMap(migratedData.timeSignatureMap),
        markers: { markers: migratedData.markers ?? [], sections: [] },
        takeLanes: migratedData.takeLanes,
    };
    publishArrangementState([arrangement], defaultArrangementId, vcaTracksMigrated);
    loadSnapshot(arrangement);
}
