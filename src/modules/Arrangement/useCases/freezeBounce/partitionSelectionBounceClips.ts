import { continuesLoopingMidiPhase, loopingMidiLengthEntry, midiFragmentWindowEntry } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type TempoTimeline } from '../../models/TempoTimeline';
import { type Clip } from '../../models/Track';
import { applySlicedClipFades } from '../clipEditing/applySlicedClipFades';
import { audioSourceAtBeat } from '../clipEditing/audioSourceAtBeat';
import { stripCutEdgeMicroFades } from '../clipEditing/stripCutEdgeMicroFades';

export type SelectionBounceSplitOp = {
    sourceClipId: string;
    newClipId: string;
    splitBeat: number;
    discardBeforeBeat?: number;
    copiesLoopMaterial: boolean;
};

export type PartitionedSelectionClips = {
    keptClips: Clip[];
    keptRightClipIds: string[];
    removedMidiClipIds: string[];
    removedTakeClipIds: string[];
    reKeyTargets: Map<string, string>;
    sourceMidiClipIds: string[];
    generatedMidiClipIds: string[];
    splitOps: SelectionBounceSplitOp[];
};

/** A shortened left fragment must not redefine an implicit original repeat period. */
function bouncedLeftContentEntry(clip: Clip) {
    if (clip.type === 'midi') {
        return loopingMidiLengthEntry(clip);
    }
    if (!clip.loopEnabled || clip.loopLength !== undefined) {
        return {};
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clip.endBeat - clip.startBeat,
        loopEnabled: true,
    });
    return { loopLength: loopLengthBeats };
}

/** A right audio fragment keeps its physical entry and the original pass/reset grid. */
function bouncedRightContentEntry(clip: Clip, endBeat: number, timeline: TempoTimeline) {
    if (clip.type === 'midi') {
        return midiFragmentWindowEntry(clip, endBeat, endBeat);
    }
    const source = audioSourceAtBeat(clip, endBeat, timeline);
    return source ? { ...source, midiOffsetBeats: 0 } : null;
}

type RightSourceEntry = NonNullable<ReturnType<typeof bouncedRightContentEntry>>;

function buildLeftFragment(input: { clip: Clip; startBeat: number; timeline: TempoTimeline; name?: string }): Clip {
    const draft: Clip = {
        ...input.clip,
        endBeat: input.startBeat,
        ...bouncedLeftContentEntry(input.clip),
    };
    if (input.name !== undefined) {
        draft.name = input.name;
    }
    return stripCutEdgeMicroFades(
        applySlicedClipFades(
            draft,
            input.clip,
            { startBeat: input.clip.startBeat, endBeat: input.startBeat },
            input.timeline
        ),
        { start: false, end: true }
    );
}

function buildRightFragment(input: {
    clip: Clip;
    rightClipId: string;
    endBeat: number;
    rightSource: RightSourceEntry;
    timeline: TempoTimeline;
    name?: string;
}): Clip {
    const draft: Clip = {
        ...input.clip,
        id: input.rightClipId,
        startBeat: input.endBeat,
        audioOffsetBeats: (input.clip.audioOffsetBeats ?? 0) + (input.endBeat - input.clip.startBeat),
        ...input.rightSource,
    };
    if (input.name !== undefined) {
        draft.name = input.name;
    }
    return stripCutEdgeMicroFades(
        applySlicedClipFades(
            draft,
            input.clip,
            { startBeat: input.endBeat, endBeat: input.clip.endBeat },
            input.timeline
        ),
        { start: true, end: false }
    );
}

function partitionSpanningClip(input: {
    out: PartitionedSelectionClips;
    clip: Clip;
    startBeat: number;
    endBeat: number;
    rightSource: RightSourceEntry;
    timeline: TempoTimeline;
}): void {
    const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
    input.out.keptRightClipIds.push(rightClipId);
    input.out.reKeyTargets.set(input.clip.id, rightClipId);
    input.out.keptClips.push(
        buildLeftFragment({
            clip: input.clip,
            startBeat: input.startBeat,
            timeline: input.timeline,
            name: `${input.clip.name} (L)`,
        }),
        buildRightFragment({
            clip: input.clip,
            rightClipId,
            endBeat: input.endBeat,
            rightSource: input.rightSource,
            timeline: input.timeline,
            name: `${input.clip.name} (R)`,
        })
    );
    if (input.clip.type === 'midi') {
        input.out.generatedMidiClipIds.push(rightClipId);
        input.out.splitOps.push({
            sourceClipId: input.clip.id,
            newClipId: rightClipId,
            splitBeat: input.endBeat - input.clip.startBeat + (input.clip.midiOffsetBeats ?? 0),
            discardBeforeBeat: input.startBeat - input.clip.startBeat + (input.clip.midiOffsetBeats ?? 0),
            copiesLoopMaterial: continuesLoopingMidiPhase(input.clip),
        });
    }
}

function partitionLeftEdgeClip(input: {
    out: PartitionedSelectionClips;
    clip: Clip;
    startBeat: number;
    timeline: TempoTimeline;
}): void {
    input.out.keptClips.push(
        buildLeftFragment({ clip: input.clip, startBeat: input.startBeat, timeline: input.timeline })
    );
    if (input.clip.type === 'midi') {
        const mediaSplit = input.startBeat - input.clip.startBeat + (input.clip.midiOffsetBeats ?? 0);
        const discardId = `clip-bsel-discard-${crypto.randomUUID().slice(0, 8)}`;
        input.out.generatedMidiClipIds.push(discardId);
        input.out.splitOps.push({
            sourceClipId: input.clip.id,
            newClipId: discardId,
            splitBeat: mediaSplit,
            discardBeforeBeat: mediaSplit,
            copiesLoopMaterial: continuesLoopingMidiPhase(input.clip),
        });
        input.out.removedMidiClipIds.push(discardId);
    }
}

function partitionRightEdgeClip(input: {
    out: PartitionedSelectionClips;
    clip: Clip;
    endBeat: number;
    rightSource: RightSourceEntry;
    timeline: TempoTimeline;
}): void {
    const rightClipId = `clip-bsel-${crypto.randomUUID().slice(0, 8)}`;
    input.out.keptRightClipIds.push(rightClipId);
    input.out.reKeyTargets.set(input.clip.id, rightClipId);
    input.out.keptClips.push(
        buildRightFragment({
            clip: input.clip,
            rightClipId,
            endBeat: input.endBeat,
            rightSource: input.rightSource,
            timeline: input.timeline,
        })
    );
    if (input.clip.type === 'midi') {
        input.out.generatedMidiClipIds.push(rightClipId);
        const mediaSplit = input.endBeat - input.clip.startBeat + (input.clip.midiOffsetBeats ?? 0);
        input.out.splitOps.push({
            sourceClipId: input.clip.id,
            newClipId: rightClipId,
            splitBeat: mediaSplit,
            discardBeforeBeat: mediaSplit,
            copiesLoopMaterial: continuesLoopingMidiPhase(input.clip),
        });
        input.out.removedMidiClipIds.push(input.clip.id);
    }
}

function partitionOverlappingClip(input: {
    out: PartitionedSelectionClips;
    clip: Clip;
    startBeat: number;
    endBeat: number;
    timeline: TempoTimeline;
}): boolean {
    const { out, clip, startBeat, endBeat, timeline } = input;
    if (clip.type === 'midi') {
        out.sourceMidiClipIds.push(clip.id);
    }
    if (clip.startBeat >= startBeat && clip.endBeat <= endBeat) {
        out.removedMidiClipIds.push(clip.id);
        out.removedTakeClipIds.push(clip.id);
        return true;
    }
    if (clip.endBeat <= endBeat) {
        partitionLeftEdgeClip({ out, clip, startBeat, timeline });
        return true;
    }
    const rightSource = bouncedRightContentEntry(clip, endBeat, timeline);
    if (rightSource === null) {
        return false;
    }
    if (clip.startBeat < startBeat) {
        partitionSpanningClip({ out, clip, startBeat, endBeat, rightSource, timeline });
        return true;
    }
    partitionRightEdgeClip({ out, clip, endBeat, rightSource, timeline });
    return true;
}

/**
 * Partial overlaps are split at the selection edges so out-of-range material
 * survives (ledger M-031) — same split convention as deleteTimeRange (#608).
 * Fully-inside clips are removed with their MIDI data and takes cleaned;
 * spanning and right-edge survivors are re-keyed onto their fresh right id.
 */
export function partitionSelectionBounceClips(
    clips: readonly Clip[],
    startBeat: number,
    endBeat: number,
    timeline: TempoTimeline
): PartitionedSelectionClips | null {
    const out: PartitionedSelectionClips = {
        keptClips: [],
        keptRightClipIds: [],
        removedMidiClipIds: [],
        removedTakeClipIds: [],
        reKeyTargets: new Map(),
        sourceMidiClipIds: [],
        generatedMidiClipIds: [],
        splitOps: [],
    };

    for (const clip of clips) {
        if (clip.endBeat <= startBeat || clip.startBeat >= endBeat) {
            out.keptClips.push(clip);
            continue;
        }
        if (!partitionOverlappingClip({ out, clip, startBeat, endBeat, timeline })) {
            return null;
        }
    }

    return out;
}
