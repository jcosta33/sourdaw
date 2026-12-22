import { type ProjectContext } from '../../models/ProjectContext';
import { findIntroducedObjectRanges } from '../../transformers/promptParser/hasHighLevelCreationEvidence';

import { CREATED_OBJECT_NOUN } from './batchLocalBindingProducers';
import { type Range } from './readProtectionSlots';

/** A reference a comparison measures against ("brighter than the Snare"), which the request does not edit. */
const COMPARISON_REFERENCE_LEAD = /\bthan\s+(?:the\s+|my\s+|our\s+|your\s+)?$/iu;

/**
 * Whether a reference names something other than an object the request edits: a comparison's
 * reference, or a word inside an object the request creates ("add a Kick Parallel track"), read with
 * the plan-created object route's creation-evidence rules.
 */
function namesNoEditTarget(reference: Range, unquoted: string, createdObjects: readonly Range[]): boolean {
    return (
        COMPARISON_REFERENCE_LEAD.test(unquoted.slice(0, reference.start)) ||
        createdObjects.some((created) => reference.start >= created.start && reference.end <= created.end)
    );
}

/** The ids of the objects the request names to edit, outside every protection slot. */
function readEditedObjectIds(
    references: ReadonlyArray<Range & { denotes: ReadonlySet<string> }>,
    slots: readonly Range[],
    unquoted: string
): Set<string> {
    // Read over the request with quotations masked and project names intact, which the creation reader needs.
    const createdObjects = findIntroducedObjectRanges(unquoted, CREATED_OBJECT_NOUN);
    const edited = references.filter(
        (reference) =>
            !slots.some((slot) => reference.start >= slot.start && reference.end <= slot.end) &&
            !namesNoEditTarget(reference, unquoted, createdObjects)
    );
    return new Set(edited.flatMap((reference) => Array.from(reference.denotes)));
}

/** Whether the ids name the track itself, or a clip or device on it. */
export function denotesTrackOrContent(track: ProjectContext['tracks'][number], ids: ReadonlySet<string>): boolean {
    return (
        ids.has(track.id) ||
        track.clips.some((clip) => ids.has(clip.id)) ||
        track.devices.some((device) => ids.has(device.id))
    );
}

/**
 * The tracks the request names as its own edit targets: `named` by their own names, which is what "it" can
 * point at, and `edited` also by the name of a clip or device they own, which the rest of the mix leaves out.
 */
export function readRequestTargetTrackIds(
    references: ReadonlyArray<Range & { denotes: ReadonlySet<string> }>,
    slots: readonly Range[],
    context: ProjectContext,
    unquoted: string
): { named: Set<string>; edited: Set<string> } {
    const ids = readEditedObjectIds(references, slots, unquoted);
    const named = context.tracks.filter((track) => ids.has(track.id));
    const edited = context.tracks.filter((track) => denotesTrackOrContent(track, ids));
    return { named: new Set(named.map((track) => track.id)), edited: new Set(edited.map((track) => track.id)) };
}
