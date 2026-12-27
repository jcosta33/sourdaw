import { DOC_PREFIX_ROOT, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { isRecord } from '#/utils/structuralEquality';

import { type Clip } from '../../models/Track';

import { readAutomergeObjectId } from './readAutomergeObjectId';

export type MidiClipObjectIds = {
    notes: string | null;
    cc: string | null;
    pitchBend: string | null;
};

export type RawTrackAuthoritySnapshot = {
    rawDoc: Record<string, unknown>;
    rawTracksNode: Record<string, unknown>;
    rawTrack: Record<string, unknown>;
    trackObjectId: string;
};

export type SelectionBounceRawAuthority = {
    trackObjectId: string | null;
    clipObjectIds: Map<string, string>;
    midiObjectIds: Map<string, MidiClipObjectIds>;
};

export type CapturedSelectionBounceRawAuthority = SelectionBounceRawAuthority & {
    rawTrackAuthority: RawTrackAuthoritySnapshot | null;
};

type CaptureSelectionBounceRawAuthorityInput = {
    trackId: string;
    expectedTrackObjectId?: string;
    clips?: readonly Clip[];
    midiClipIds?: readonly string[];
};

function readRawTrackAuthority(trackId: string): RawTrackAuthoritySnapshot | null {
    const rawDoc = getCrdtDoc<unknown>(DOC_PREFIX_ROOT);
    if (!isRecord(rawDoc) || !isRecord(rawDoc.tracks) || !Array.isArray(rawDoc.tracks.tracks)) {
        return null;
    }
    const matches = rawDoc.tracks.tracks.filter(
        (candidate): candidate is Record<string, unknown> => isRecord(candidate) && candidate.id === trackId
    );
    const rawTrack = matches.length === 1 ? matches.at(0) : undefined;
    if (!rawTrack) {
        return null;
    }
    const trackObjectId = readAutomergeObjectId(rawTrack);
    if (trackObjectId === null) {
        return null;
    }
    return { rawDoc, rawTracksNode: rawDoc.tracks, rawTrack, trackObjectId };
}

function captureClipObjectIds(rawTrack: Record<string, unknown>, clips: readonly Clip[]): Map<string, string> {
    const objectIds = new Map<string, string>();
    if (clips.length === 0 || !Array.isArray(rawTrack.clips)) {
        return objectIds;
    }
    const ownedIds = new Set(clips.map((clip) => clip.id));
    for (const rawClip of rawTrack.clips) {
        if (!isRecord(rawClip) || typeof rawClip.id !== 'string' || !ownedIds.has(rawClip.id)) {
            continue;
        }
        const objectId = readAutomergeObjectId(rawClip);
        if (objectId !== null) {
            objectIds.set(rawClip.id, objectId);
        }
    }
    return objectIds;
}

function readMidiArrayObjectId(rawMap: Record<string, unknown> | undefined, clipId: string): string | null {
    const entry = rawMap?.[clipId];
    return Array.isArray(entry) ? readAutomergeObjectId(entry) : null;
}

function captureMidiObjectIds(
    rawDoc: Record<string, unknown>,
    clipIds: readonly string[]
): Map<string, MidiClipObjectIds> {
    const objectIds = new Map<string, MidiClipObjectIds>();
    if (clipIds.length === 0 || !isRecord(rawDoc.midi)) {
        return objectIds;
    }
    const rawMidi = rawDoc.midi;
    const notesByClipId = isRecord(rawMidi.notesByClipId) ? rawMidi.notesByClipId : undefined;
    const ccByClipId = isRecord(rawMidi.ccByClipId) ? rawMidi.ccByClipId : undefined;
    const pitchBendByClipId = isRecord(rawMidi.pitchBendByClipId) ? rawMidi.pitchBendByClipId : undefined;
    for (const clipId of clipIds) {
        objectIds.set(clipId, {
            notes: readMidiArrayObjectId(notesByClipId, clipId),
            cc: readMidiArrayObjectId(ccByClipId, clipId),
            pitchBend: readMidiArrayObjectId(pitchBendByClipId, clipId),
        });
    }
    return objectIds;
}

export function captureSelectionBounceRawAuthority({
    trackId,
    expectedTrackObjectId,
    clips = [],
    midiClipIds = [],
}: CaptureSelectionBounceRawAuthorityInput): CapturedSelectionBounceRawAuthority {
    const rawTrackAuthority = readRawTrackAuthority(trackId);
    if (
        !rawTrackAuthority ||
        (expectedTrackObjectId !== undefined && rawTrackAuthority.trackObjectId !== expectedTrackObjectId)
    ) {
        return {
            rawTrackAuthority: null,
            trackObjectId: null,
            clipObjectIds: new Map(),
            midiObjectIds: new Map(),
        };
    }

    return {
        rawTrackAuthority,
        trackObjectId: rawTrackAuthority.trackObjectId,
        clipObjectIds: captureClipObjectIds(rawTrackAuthority.rawTrack, clips),
        midiObjectIds: captureMidiObjectIds(rawTrackAuthority.rawDoc, midiClipIds),
    };
}
