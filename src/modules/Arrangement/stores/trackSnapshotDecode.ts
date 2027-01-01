import { deduplicateClipIds } from '#/utils/deduplicateClipIds';
import { deduplicateTrackIds } from '#/utils/deduplicateTrackIds';
import { breakTrackParentCycles } from '#/utils/trackParentCycles';

import { normalizeTrack, type Clip, type Track, type TrackAlternative, type TrackKind } from '../models/Track';

import { normalize_clip_array } from './trackClipSnapshot';
import {
    normalize_device_array,
    normalize_freeze_state,
    normalize_midi_fx_array,
    normalize_send_array,
    normalize_track_alternative_array,
} from './trackDeviceSnapshot';
import {
    get_own_value,
    is_automation_mode,
    is_finite_number,
    is_input_monitoring,
    is_not_null,
    is_plain_object,
    is_string_or_null,
    is_track_kind,
    type PlainObject,
} from './trackValueValidation';

type TrackSnapshotState = {
    tracks: Track[];
    selectedTrackId: string | null;
};

type TrackFields = Partial<Track> & { id: string; name: string; kind: TrackKind };

function apply_track_mixer_fields(source: PlainObject, target: TrackFields): void {
    if (typeof source.muted === 'boolean') {
        target.muted = source.muted;
    }
    if (typeof source.soloed === 'boolean') {
        target.soloed = source.soloed;
    }
    if (typeof source.armed === 'boolean') {
        target.armed = source.armed;
    }
    if (is_finite_number(source.gain)) {
        target.gain = source.gain;
    }
    if (is_finite_number(source.pan)) {
        target.pan = source.pan;
    }
    if (typeof source.color === 'string') {
        target.color = source.color;
    }
}

function apply_track_collection_fields(source: PlainObject, target: TrackFields): void {
    const clips = normalize_clip_array(source.clips);
    const devices = normalize_device_array(source.devices);
    const sends = normalize_send_array(source.sends);
    const midi_fx = normalize_midi_fx_array(source.midiFx);
    const freeze_state = normalize_freeze_state(source.freezeState);

    if (clips) {
        target.clips = clips;
    }
    if (devices) {
        target.devices = devices;
    }
    if (sends) {
        target.sends = sends;
    }
    if (midi_fx) {
        target.midiFx = midi_fx;
    }
    if (typeof source.frozen === 'boolean') {
        target.frozen = source.frozen;
    }
    if (typeof source.frozenBufferId === 'string') {
        target.frozenBufferId = source.frozenBufferId;
    }
    if (freeze_state) {
        target.freezeState = freeze_state;
    }
}

function apply_track_structure_fields(source: PlainObject, target: TrackFields): void {
    if (is_string_or_null(source.parentId)) {
        target.parentId = source.parentId;
    }
    if (typeof source.collapsed === 'boolean') {
        target.collapsed = source.collapsed;
    }
    if (is_input_monitoring(source.inputMonitoring)) {
        target.inputMonitoring = source.inputMonitoring;
    }
    if (typeof source.hidden === 'boolean') {
        target.hidden = source.hidden;
    }
    if (typeof source.disabled === 'boolean') {
        target.disabled = source.disabled;
    }
    if (is_finite_number(source.height)) {
        target.height = source.height;
    }
    if (typeof source.outputId === 'string') {
        target.outputId = source.outputId;
    }
}

function apply_track_routing_fields(source: PlainObject, target: TrackFields): void {
    if (is_automation_mode(source.automationMode)) {
        target.automationMode = source.automationMode;
    }
    if (is_string_or_null(source.groupId)) {
        target.groupId = source.groupId;
    }
    if (typeof source.soloSafe === 'boolean') {
        target.soloSafe = source.soloSafe;
    }
    if (typeof source.notes === 'string') {
        target.notes = source.notes;
    }
    if (is_string_or_null(source.inputId)) {
        target.inputId = source.inputId;
    }
}

function apply_track_alternative_fields(source: PlainObject, target: TrackFields): void {
    if (typeof source.activeAlternativeId === 'string') {
        target.activeAlternativeId = source.activeAlternativeId;
    }
    const alternatives = normalize_track_alternative_array(source.alternatives);
    if (alternatives) {
        target.alternatives = alternatives;
    }
    if (is_string_or_null(source.vcaGroupId)) {
        target.vcaGroupId = source.vcaGroupId;
    }
    if (is_string_or_null(source.midiOutputTrackId)) {
        target.midiOutputTrackId = source.midiOutputTrackId;
    }
    if (typeof source.followChordTrack === 'boolean') {
        target.followChordTrack = source.followChordTrack;
    }
    if (typeof source.showVariationLanes === 'boolean') {
        target.showVariationLanes = source.showVariationLanes;
    }
}

function apply_track_optional_fields(input: { source: PlainObject; target: TrackFields }): void {
    apply_track_mixer_fields(input.source, input.target);
    apply_track_collection_fields(input.source, input.target);
    apply_track_structure_fields(input.source, input.target);
    apply_track_routing_fields(input.source, input.target);
    apply_track_alternative_fields(input.source, input.target);
}

function normalize_track_row(value: unknown): Track | null {
    if (!is_plain_object(value)) {
        return null;
    }

    if (typeof value.id !== 'string' || !is_track_kind(value.kind)) {
        return null;
    }

    const track_input: Partial<Track> & { id: string; name: string; kind: TrackKind } = {
        id: value.id,
        name: typeof value.name === 'string' ? value.name : '',
        kind: value.kind,
    };

    apply_track_optional_fields({ source: value, target: track_input });

    return normalizeTrack(track_input);
}

function keeps_every_row(source: unknown, decoded: readonly unknown[]): boolean {
    return source === undefined || (Array.isArray(source) && source.length === decoded.length);
}

function keeps_every_clip_row(source: unknown, decoded: readonly Clip[]): boolean {
    if (source === undefined) {
        return true;
    }
    if (!Array.isArray(source) || !keeps_every_row(source, decoded)) {
        return false;
    }
    return decoded.every((clip, index) => {
        const source_clip: unknown = source[index];
        const source_knead = is_plain_object(source_clip) ? source_clip.kneadState : undefined;
        const source_blobs = is_plain_object(source_knead) ? source_knead.blobs : undefined;
        return keeps_every_row(source_blobs, clip.kneadState?.blobs ?? []);
    });
}

function keeps_every_alternative_row(source: unknown, decoded: readonly TrackAlternative[]): boolean {
    if (source === undefined) {
        return true;
    }
    if (!Array.isArray(source) || !keeps_every_row(source, decoded)) {
        return false;
    }
    return decoded.every((alternative, index) => {
        const source_alternative: unknown = source[index];
        const source_clips = is_plain_object(source_alternative) ? source_alternative.clips : undefined;
        return keeps_every_clip_row(source_clips, alternative.clips);
    });
}

function keeps_every_track_row(source: PlainObject, track: Track): boolean {
    return (
        keeps_every_clip_row(source.clips, track.clips) &&
        keeps_every_row(source.devices, track.devices) &&
        keeps_every_row(source.sends, track.sends) &&
        keeps_every_row(source.midiFx, track.midiFx) &&
        keeps_every_alternative_row(source.alternatives, track.alternatives)
    );
}

/**
 * Decodes one captured track row (an undo snapshot) through the same row law
 * the store projects with, so a restore writes exactly what the store holds.
 * The projection drops a malformed clip, device, send, MIDI effect, alternative
 * or pitch blob from a stored document; a restore refuses instead, because the
 * rest of its payload still writes that row's MIDI and satellite data.
 */
export function decodeTrackSnapshot(value: unknown): Track | null {
    const track = normalize_track_row(value);
    if (!track || !is_plain_object(value) || !keeps_every_track_row(value, track)) {
        return null;
    }
    return track;
}

function normalize_tracks(value: unknown): Track[] {
    const rows = Array.isArray(value) ? value.map(normalize_track_row).filter(is_not_null) : [];
    return deduplicateClipIds(breakTrackParentCycles(deduplicateTrackIds(rows)));
}

export function sanitizeTrackSnapshot(value: unknown): TrackSnapshotState {
    if (!is_plain_object(value)) {
        return { tracks: [], selectedTrackId: null };
    }

    const tracks_property = get_own_value({ value, key: 'tracks' });
    const tracks = tracks_property.found ? normalize_tracks(tracks_property.value) : [];
    const selected_track_id = get_own_value({ value, key: 'selectedTrackId' });

    if (
        !selected_track_id.found ||
        typeof selected_track_id.value !== 'string' ||
        !tracks.some((track) => track.id === selected_track_id.value)
    ) {
        return { tracks, selectedTrackId: null };
    }

    return { tracks, selectedTrackId: selected_track_id.value };
}
