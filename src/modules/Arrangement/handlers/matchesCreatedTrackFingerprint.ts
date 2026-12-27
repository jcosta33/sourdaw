import { matchesJsonFingerprint } from '#/utils/jsonSemanticEquality';
import { isRecord } from '#/utils/structuralEquality';

import { withoutClipViewFields } from '../models/ClipViewFields';
import { withSaveWrittenDeviceFieldsFrom } from '../models/SaveWrittenDeviceFields';
import { withoutTrackViewFields } from '../models/TrackViewFields';

function withoutClipViewFieldsInList(clips: readonly unknown[]): unknown[] {
    return clips.map((clip: unknown) => {
        if (!isRecord(clip)) {
            return clip;
        }
        return withoutClipViewFields(clip);
    });
}

function withoutFieldsNoUndoProtects(track: unknown): unknown {
    if (!isRecord(track) || !Array.isArray(track.devices)) {
        return track;
    }
    const devices: unknown[] = track.devices.map((device: unknown) =>
        isRecord(device) ? withSaveWrittenDeviceFieldsFrom(device, {}) : device
    );
    const normalized: Record<string, unknown> = { ...withoutTrackViewFields(track), devices };
    if (Array.isArray(track.clips)) {
        normalized.clips = withoutClipViewFieldsInList(track.clips);
    }
    if (Array.isArray(track.alternatives)) {
        normalized.alternatives = track.alternatives.map((alternative: unknown) => {
            if (!isRecord(alternative) || !Array.isArray(alternative.clips)) {
                return alternative;
            }
            return { ...alternative, clips: withoutClipViewFieldsInList(alternative.clips) };
        });
    }
    return normalized;
}

function parseFingerprint(fingerprint: string): { valid: true; value: unknown } | { valid: false } {
    try {
        return { valid: true, value: JSON.parse(fingerprint) };
    } catch {
        return { valid: false };
    }
}

/**
 * Whether a created track still matches the fingerprint its creation left, with every
 * device's save-written fields, the track's view fields, and clip view fields
 * (`isInlineEditing` on `track.clips` and `track.alternatives[*].clips`) set aside on both
 * sides. A save writes the device fields through the non-undoable `setExternalPluginState`
 * capture, which no user gesture authored and no undo entry protects; the same rule as
 * `deviceMatches` in `handleRestoreTrackClipStates`. Track and clip view fields change with
 * no undo entry either. Every other field, device fields included, still counts.
 */
export function matchesCreatedTrackFingerprint(track: unknown, fingerprint: string): boolean {
    const parsed = parseFingerprint(fingerprint);
    if (!parsed.valid) {
        return false;
    }
    return matchesJsonFingerprint(
        withoutFieldsNoUndoProtects(track),
        JSON.stringify(withoutFieldsNoUndoProtects(parsed.value))
    );
}
