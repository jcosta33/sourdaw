import {
    areMidiOutputRoutesStructurallyValid,
    clearInvalidMidiOutputRoutes,
    type MidiOutputRoutingTrack,
} from '#/utils/midiOutputRouting';

import type { ArrangementStoreState } from './arrangementStore';

type PlainObject = { [key: string]: unknown };

const invalid_raw_route_placeholder = '\u0000invalid-midi-route';

function is_plain_object(value: unknown): value is PlainObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clearInvalidSnapshotMidiRoutes(state: ArrangementStoreState): ArrangementStoreState {
    let changed = false;
    const arrangements = state.arrangements.map((snapshot) => {
        const tracks = snapshot.tracks.tracks;
        if (areMidiOutputRoutesStructurallyValid(tracks)) {
            return snapshot;
        }
        changed = true;
        return {
            ...snapshot,
            tracks: { ...snapshot.tracks, tracks: clearInvalidMidiOutputRoutes(tracks) },
        };
    });
    return changed ? { ...state, arrangements } : state;
}

function raw_route(value: unknown): string | null {
    if (typeof value === 'string') {
        return value;
    }
    // A truthy non-string route can never name a real destination, but the
    // projection still clears it; the placeholder keeps that same verdict.
    return value ? invalid_raw_route_placeholder : null;
}

function raw_routing_track(row: unknown): MidiOutputRoutingTrack | null {
    if (!is_plain_object(row) || typeof row.id !== 'string') {
        return null;
    }
    return {
        id: row.id,
        kind: typeof row.kind === 'string' ? row.kind : '',
        midiOutputTrackId: raw_route(row.midiOutputTrackId),
    };
}

/**
 * Mirrors the snapshot route clearing on the raw slot, so the declared-discard
 * hook removes exactly what the projection strips and nothing else.
 */
export function discardInvalidSnapshotMidiRoutes(snapshot: PlainObject): PlainObject {
    const tracks_section = snapshot.tracks;
    if (!is_plain_object(tracks_section) || !Array.isArray(tracks_section.tracks)) {
        return snapshot;
    }
    const rows = tracks_section.tracks;
    const routing_tracks = rows
        .map(raw_routing_track)
        .filter((track): track is MidiOutputRoutingTrack => track !== null);
    if (areMidiOutputRoutesStructurallyValid(routing_tracks)) {
        return snapshot;
    }

    const invalid_ids = new Set(
        clearInvalidMidiOutputRoutes(routing_tracks)
            .filter((track, index) => track.midiOutputTrackId !== routing_tracks[index]?.midiOutputTrackId)
            .map((track) => track.id)
    );
    const next_rows = rows.map((row) => {
        if (!is_plain_object(row) || typeof row.id !== 'string' || !invalid_ids.has(row.id)) {
            return row;
        }
        return { ...row, midiOutputTrackId: null };
    });
    return { ...snapshot, tracks: { ...tracks_section, tracks: next_rows } };
}
