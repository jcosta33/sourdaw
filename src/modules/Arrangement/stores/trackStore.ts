import { createStore } from '#/infra/store/createStore';
import {
    AutomergeStorageWriteConflictError,
    createAutomergeStorage,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearInvalidMidiOutputRoutes } from '#/utils/midiOutputRouting';
import { valuesEqual } from '#/utils/structuralEquality';

import { type Clip, type Track } from '../models/Track';

import { decodeRebasedTrackSnapshot } from './decodeRebasedTrackSnapshot';
import {
    captureTempoAudioSourceTrackMetadata,
    projectTempoAudioSourceTrackWrite,
    tempoAudioSourceTrackIntentMatches,
    type TempoAudioSourceWriteIntent,
} from './tempoAudioSourceWriteIntent';
import { normalize_clip } from './trackClipSnapshot';
import { encodeTracksForCrdt, trackCrdtEntityIdentity } from './trackCrdtEncoding';
import { rebasePendingTracks } from './trackPendingRebase';
import { readTrackSelectionIntent } from './trackSelectionIntent';
import { sanitizeTrackSnapshot } from './trackSnapshotDecode';
import { is_not_null, is_plain_object, is_string_or_null } from './trackValueValidation';

export type {
    AutomationMode,
    Clip,
    ClipKneadBlob,
    ClipKneadState,
    Device,
    DeviceStateChunk,
    DeviceStateValue,
    FollowAction,
    InputMonitoring,
    Send,
    StretchMode,
    Track,
    TrackAlternative,
    TrackKind,
} from '../models/Track';

const DOC_PREFIX_ROOT = 'root';

export type TrackStoreState = {
    tracks: Track[];
    selectedTrackId: string | null;
    /** E1: Ephemeral AI-suggested clips not yet part of the tracks. */
    ghostClips?: (Clip & { trackId: string })[];
};

export const defaultTrackState: TrackStoreState = {
    tracks: [],
    selectedTrackId: null,
    ghostClips: [],
};

type TrackTransientState = Pick<TrackStoreState, 'selectedTrackId' | 'ghostClips'>;

const defaultTrackTransientState: TrackTransientState = {
    selectedTrackId: defaultTrackState.selectedTrackId,
    ghostClips: defaultTrackState.ghostClips,
};

function get_valid_transient_state(value: unknown): TrackTransientState | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (!is_string_or_null(value.selectedTrackId)) {
        return null;
    }

    if ('ghostClips' in value && !Array.isArray(value.ghostClips)) {
        return null;
    }

    return {
        selectedTrackId: value.selectedTrackId,
        ghostClips: Array.isArray(value.ghostClips) ? value.ghostClips.map(normalize_clip).filter(is_not_null) : [],
    };
}

function get_current_track_transient_state(): TrackTransientState {
    return get_valid_transient_state(trackStore.value) ?? defaultTrackTransientState;
}

function resolve_requested_selection(input: {
    authorityTransient: TrackTransientState;
    localValue: TrackStoreState;
    previous: TrackStoreState | undefined;
    localTransient: TrackTransientState;
}): string | null {
    const selection_intent = readTrackSelectionIntent(input.localValue);
    const preserves_previous =
        input.previous !== undefined &&
        (selection_intent?.owner !== undefined ||
            (selection_intent === undefined && input.localValue.selectedTrackId === input.previous.selectedTrackId));
    return preserves_previous ? input.authorityTransient.selectedTrackId : input.localTransient.selectedTrackId;
}

function resolve_projected_ghost_clips(input: {
    authorityTransient: TrackTransientState;
    localValue: TrackStoreState;
    previous: TrackStoreState | undefined;
    localTransient: TrackTransientState;
}): TrackStoreState['ghostClips'] {
    const unchanged_previous_ghosts =
        input.previous !== undefined && input.localValue.ghostClips === input.previous.ghostClips;
    return unchanged_previous_ghosts ? input.authorityTransient.ghostClips : input.localTransient.ghostClips;
}

function project_track_local_state(input: {
    authorityValue: TrackStoreState;
    localValue: TrackStoreState;
    previousLocalValue?: TrackStoreState;
}): TrackStoreState {
    const local_state = get_valid_transient_state(input.localValue);
    const transient_state = local_state ?? defaultTrackTransientState;
    const previous = local_state ? input.previousLocalValue : undefined;
    const authority_transient = get_valid_transient_state(input.authorityValue) ?? defaultTrackTransientState;
    const requested_selection = resolve_requested_selection({
        authorityTransient: authority_transient,
        localValue: input.localValue,
        previous,
        localTransient: transient_state,
    });
    const selected_track_id = input.authorityValue.tracks.some((track) => track.id === requested_selection)
        ? requested_selection
        : null;
    const ghost_clips = resolve_projected_ghost_clips({
        authorityTransient: authority_transient,
        localValue: input.localValue,
        previous,
        localTransient: transient_state,
    });
    if (
        input.authorityValue.selectedTrackId === selected_track_id &&
        (valuesEqual(input.authorityValue.ghostClips, ghost_clips) ||
            (input.authorityValue.ghostClips === undefined && ghost_clips?.length === 0))
    ) {
        return input.authorityValue;
    }
    return {
        ...input.authorityValue,
        selectedTrackId: selected_track_id,
        ghostClips: ghost_clips,
    };
}

function sanitize_track_store_state_from_crdt(value: unknown): TrackStoreState {
    const transient_state = get_current_track_transient_state();
    const snapshot_state = sanitizeTrackSnapshot(value);
    const tracks = clearInvalidMidiOutputRoutes(snapshot_state.tracks);

    // `sanitizeTrackSnapshot` already nulls a `selectedTrackId` that does not
    // resolve against *its own* input, but that check ran against the CRDT
    // payload, not against the live transient value merged in below. Without
    // re-validating here, a track deleted by a collab peer (or dropped by
    // malformed hydration) left `selectedTrackId` pointing at nothing.
    const selected_track_still_exists = tracks.some((track) => track.id === transient_state.selectedTrackId);

    return {
        tracks,
        selectedTrackId: selected_track_still_exists ? transient_state.selectedTrackId : null,
        ghostClips: transient_state.ghostClips,
    };
}

export const trackStore = createStore<TrackStoreState>({
    storage: createAutomergeStorage<TrackStoreState, readonly TempoAudioSourceWriteIntent[]>(
        DOC_PREFIX_ROOT,
        'tracks',
        {
            toCrdt: ({ tracks }) => ({ tracks: encodeTracksForCrdt(tracks) }),
            fromCrdt: sanitize_track_store_state_from_crdt,
            isLocalRuntimeStateUpdate: ({ currentValue, nextValue }) => nextValue.tracks === currentValue.tracks,
            preserveLocalRuntimeStateOnRecompute: true,
            projectCommittedLocalState: project_track_local_state,
            writeMetadata: {
                capture: captureTempoAudioSourceTrackMetadata,
                reduce: ({ current, captured }) => {
                    const pending = current ? current.slice() : [];
                    pending.push(...captured);
                    return pending;
                },
            },
            mutateCrdtWithMetadata: {
                withoutDecodedAuthority: ({ metadata, doc, value, baseValue, reconcile }) => {
                    if (metadata?.some((intent) => !tempoAudioSourceTrackIntentMatches(intent, doc))) {
                        throw new AutomergeStorageWriteConflictError(
                            'Tempo source inputs changed before the track write'
                        );
                    }
                    if (metadata?.some((intent) => 'rowClock' in intent)) {
                        const tracks = value ? projectTempoAudioSourceTrackWrite(value.tracks, metadata) : null;
                        if (!tracks || !value) {
                            throw new AutomergeStorageWriteConflictError(
                                'Tempo-map source tuple changed during projection'
                            );
                        }
                        reconcile({ ...value, tracks }, baseValue);
                        return;
                    }
                    reconcile(value, baseValue);
                },
            },
            rebasePending: (input) =>
                rebasePendingTracks(input, {
                    toDurable: (value) => ({ tracks: encodeTracksForCrdt(value.tracks) }),
                    decodeTracks: (value) => decodeRebasedTrackSnapshot(value),
                    identityByField: trackCrdtEntityIdentity,
                }),
            // Tracks, clips, devices, midiFx and alternatives all carry an `id`, so
            // the slot reconciles row by row on its own. Sends are the one
            // collection here without one: a send is identified by the bus it
            // feeds, and naming that lets two peers adjust sends to different buses
            // on the same track without overwriting each other.
            crdtEntityIdentity: trackCrdtEntityIdentity,
            // Audit CC-2 — projection default for a document without this slot, so
            // hydrate never writes the previous project's cache back into truth.
            hydrateMissing: () => defaultTrackState,
        }
    ),
    initialData: defaultTrackState,
});
