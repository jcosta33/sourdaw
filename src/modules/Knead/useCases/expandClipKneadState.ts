import { type ClipKneadState } from '#/modules/Arrangement/stores';

import { DEFAULT_KNEAD_CLIP_SETTINGS, DEFAULT_NOTE_BLOB_TUNING } from '../models/KneadClipDefaults';
import { isFiniteNumber, isRecord, sanitizeFiniteNumberArray } from '../models/KneadSanitizeGuards';
import { type KneadClipState, type NoteBlob } from '../stores/kneadStore';

type ValidBlobCore = {
    id: string;
    startTime: number;
    endTime: number;
    pitchCenterCents: number;
    originalPitchCenterCents: unknown;
    pitchCurveCents: number[];
    voicedConfidence: number;
};

function finiteNumberOr(candidate: unknown, fallback: number): number {
    return isFiniteNumber(candidate) ? candidate : fallback;
}

function booleanOr(candidate: unknown, fallback: boolean): boolean {
    return typeof candidate === 'boolean' ? candidate : fallback;
}

function parseBlobCore(value: unknown): ValidBlobCore | null {
    if (!isRecord(value)) {
        return null;
    }

    const { id, startTime, endTime, pitchCenterCents, voicedConfidence } = value;
    if (
        typeof id !== 'string' ||
        !isFiniteNumber(startTime) ||
        !isFiniteNumber(endTime) ||
        !isFiniteNumber(pitchCenterCents) ||
        !isFiniteNumber(voicedConfidence)
    ) {
        return null;
    }

    const pitchCurveCents = sanitizeFiniteNumberArray(value.pitchCurveCents);
    if (pitchCurveCents === null) {
        return null;
    }

    return {
        id,
        startTime,
        endTime,
        pitchCenterCents,
        originalPitchCenterCents: value.originalPitchCenterCents,
        pitchCurveCents,
        voicedConfidence,
    };
}

function indexExistingBlobsById(blobs: readonly NoteBlob[] | undefined): Map<string, NoteBlob[]> {
    const byId = new Map<string, NoteBlob[]>();
    if (!blobs) {
        return byId;
    }

    for (const blob of blobs) {
        const queue = byId.get(blob.id);
        if (queue) {
            queue.push(blob);
        } else {
            byId.set(blob.id, [blob]);
        }
    }
    return byId;
}

function consumeExistingBlob(byId: Map<string, NoteBlob[]>, id: string): NoteBlob | undefined {
    const queue = byId.get(id);
    if (!queue || queue.length === 0) {
        return undefined;
    }
    return queue.shift();
}

function resolveOriginalPitchCenterCents(
    projectedOriginal: unknown,
    existingBlob: NoteBlob | undefined,
    pitchCenterCents: number
): number {
    if (isFiniteNumber(projectedOriginal)) {
        return projectedOriginal;
    }
    if (isFiniteNumber(existingBlob?.originalPitchCenterCents)) {
        return existingBlob.originalPitchCenterCents;
    }
    return pitchCenterCents;
}

function expandClipKneadBlob(value: unknown, existingById: Map<string, NoteBlob[]>): NoteBlob | null {
    const core = parseBlobCore(value);
    if (!core) {
        return null;
    }

    const existingBlob = consumeExistingBlob(existingById, core.id);

    return {
        id: core.id,
        startTime: core.startTime,
        endTime: core.endTime,
        pitchCenterCents: core.pitchCenterCents,
        originalPitchCenterCents: resolveOriginalPitchCenterCents(
            core.originalPitchCenterCents,
            existingBlob,
            core.pitchCenterCents
        ),
        pitchCurveCents: core.pitchCurveCents,
        voicedConfidence: core.voicedConfidence,
        driftPercent: finiteNumberOr(existingBlob?.driftPercent, DEFAULT_NOTE_BLOB_TUNING.driftPercent),
        vibratoDepthPercent: finiteNumberOr(
            existingBlob?.vibratoDepthPercent,
            DEFAULT_NOTE_BLOB_TUNING.vibratoDepthPercent
        ),
        vibratoRateHz: finiteNumberOr(existingBlob?.vibratoRateHz, DEFAULT_NOTE_BLOB_TUNING.vibratoRateHz),
        formantShiftCents: finiteNumberOr(existingBlob?.formantShiftCents, DEFAULT_NOTE_BLOB_TUNING.formantShiftCents),
        gainDb: finiteNumberOr(existingBlob?.gainDb, DEFAULT_NOTE_BLOB_TUNING.gainDb),
        muted: booleanOr(existingBlob?.muted, DEFAULT_NOTE_BLOB_TUNING.muted),
    };
}

function numberArraysAreEqual(first: readonly number[], second: readonly number[]): boolean {
    if (first.length !== second.length) {
        return false;
    }

    for (let i = 0; i < first.length; i += 1) {
        if (!Object.is(first[i], second[i])) {
            return false;
        }
    }
    return true;
}

function blobPitchFieldsEqual(first: NoteBlob, second: NoteBlob): boolean {
    return (
        first.id === second.id &&
        Object.is(first.startTime, second.startTime) &&
        Object.is(first.endTime, second.endTime) &&
        Object.is(first.pitchCenterCents, second.pitchCenterCents) &&
        Object.is(first.originalPitchCenterCents, second.originalPitchCenterCents) &&
        Object.is(first.voicedConfidence, second.voicedConfidence) &&
        numberArraysAreEqual(first.pitchCurveCents, second.pitchCurveCents)
    );
}

function blobTuningFieldsEqual(first: NoteBlob, second: NoteBlob): boolean {
    return (
        Object.is(first.driftPercent, second.driftPercent) &&
        Object.is(first.vibratoDepthPercent, second.vibratoDepthPercent) &&
        Object.is(first.vibratoRateHz, second.vibratoRateHz) &&
        Object.is(first.formantShiftCents, second.formantShiftCents) &&
        Object.is(first.gainDb, second.gainDb) &&
        first.muted === second.muted
    );
}

function noteBlobsAreEqual(first: NoteBlob, second: NoteBlob): boolean {
    return blobPitchFieldsEqual(first, second) && blobTuningFieldsEqual(first, second);
}

function clipSettingsAreEqual(first: KneadClipState, second: KneadClipState): boolean {
    return (
        first.clipId === second.clipId &&
        Object.is(first.retuneSpeedMs, second.retuneSpeedMs) &&
        Object.is(first.toleranceCents, second.toleranceCents) &&
        Object.is(first.toleranceTimeMs, second.toleranceTimeMs) &&
        Object.is(first.humanizePercent, second.humanizePercent) &&
        first.formantPreserve === second.formantPreserve
    );
}

function kneadClipStatesAreEqual(first: KneadClipState, second: KneadClipState): boolean {
    if (!clipSettingsAreEqual(first, second) || first.blobs.length !== second.blobs.length) {
        return false;
    }

    for (let i = 0; i < first.blobs.length; i += 1) {
        const firstBlob = first.blobs[i];
        const secondBlob = second.blobs[i];
        if (!firstBlob || !secondBlob || !noteBlobsAreEqual(firstBlob, secondBlob)) {
            return false;
        }
    }
    return true;
}

function expandProjectedBlobs(
    projectedBlobs: readonly unknown[],
    existingBlobs: readonly NoteBlob[] | undefined
): NoteBlob[] {
    const existingById = indexExistingBlobsById(existingBlobs);
    const blobs: NoteBlob[] = [];
    for (const candidate of projectedBlobs) {
        const expandedBlob = expandClipKneadBlob(candidate, existingById);
        if (expandedBlob) {
            blobs.push(expandedBlob);
        }
    }
    return blobs;
}

function buildExpandedClipState(
    clipId: string,
    projected: ClipKneadState,
    existing: KneadClipState | undefined,
    blobs: NoteBlob[]
): KneadClipState {
    const fallbackRetune = finiteNumberOr(existing?.retuneSpeedMs, DEFAULT_KNEAD_CLIP_SETTINGS.retuneSpeedMs);
    const fallbackHumanize = finiteNumberOr(existing?.humanizePercent, DEFAULT_KNEAD_CLIP_SETTINGS.humanizePercent);
    const fallbackFormant = booleanOr(existing?.formantPreserve, DEFAULT_KNEAD_CLIP_SETTINGS.formantPreserve);

    return {
        clipId,
        blobs,
        retuneSpeedMs: finiteNumberOr(projected.retuneSpeedMs, fallbackRetune),
        toleranceCents: finiteNumberOr(existing?.toleranceCents, DEFAULT_KNEAD_CLIP_SETTINGS.toleranceCents),
        toleranceTimeMs: finiteNumberOr(existing?.toleranceTimeMs, DEFAULT_KNEAD_CLIP_SETTINGS.toleranceTimeMs),
        humanizePercent: finiteNumberOr(projected.humanizePercent, fallbackHumanize),
        formantPreserve: booleanOr(projected.formantPreserve, fallbackFormant),
    };
}

// Analysed notes live only in the Knead store, so an empty projected list says
// nothing about them. An edited note must still go: a peer's commit has already
// rendered its shift into the audio, and keeping it would apply the shift twice.
function keepUnshiftedBlobs(existingBlobs: readonly NoteBlob[] | undefined): NoteBlob[] {
    const kept: NoteBlob[] = [];
    for (const blob of existingBlobs ?? []) {
        const untouched = { ...blob, ...DEFAULT_NOTE_BLOB_TUNING };
        if (Object.is(blob.pitchCenterCents, blob.originalPitchCenterCents) && blobTuningFieldsEqual(blob, untouched)) {
            kept.push(blob);
        }
    }
    return kept;
}

function resolveBlobs(projectedBlobs: readonly unknown[], existingBlobs: readonly NoteBlob[] | undefined): NoteBlob[] {
    if (projectedBlobs.length === 0) {
        return keepUnshiftedBlobs(existingBlobs);
    }
    return expandProjectedBlobs(projectedBlobs, existingBlobs);
}

/**
 * Expand a persisted `ClipKneadState` from `trackStore` into a complete,
 * CRDT-valid `KneadClipState`, preserving Knead-owned clip and per-blob tuning
 * fields from any existing in-memory entry.
 *
 * Returns `existing` unchanged when the expanded value is structurally equal so
 * repeated hydrations of an unchanged document avoid spurious store writes.
 * Returns `null` when `projected` lacks a valid `blobs` array.
 */
export function expandClipKneadState(
    clipId: string,
    projected: ClipKneadState,
    existing: KneadClipState | undefined
): KneadClipState | null {
    if (!isRecord(projected) || !Array.isArray(projected.blobs)) {
        return null;
    }

    const blobs = resolveBlobs(projected.blobs, existing?.blobs);
    const expanded = buildExpandedClipState(clipId, projected, existing, blobs);

    if (existing && kneadClipStatesAreEqual(existing, expanded)) {
        return existing;
    }

    return expanded;
}
