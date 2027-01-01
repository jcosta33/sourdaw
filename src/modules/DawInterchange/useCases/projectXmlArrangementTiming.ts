import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { projectXmlClips } from './projectXmlClips';
import { projectXmlTiming, type ClipTiming, type TimelineUnit } from './projectXmlTiming';

import type { DawProjectParsedTrack, DawProjectTempoChange } from './dawProjectTypes';
import type { ParseContext } from './projectXmlWarnings';
import type { XmlQuery } from './xmlHelpers';

const { AUDIO, CLIP, NOTE, NOTES } = DAW_PROJECT_XML_TAGS;

export type ArrangementScope = {
    ownerRef: string | null;
    unit: TimelineUnit;
    originBeat: number;
    visibleStartBeat: number | null;
    visibleEndBeat: number | null;
    tempo: number | null;
};

export type TempoLawChange = DawProjectTempoChange & { id: string };

export type ArrangementParseContext = {
    context: ParseContext;
    trackById: Map<string, DawProjectParsedTrack>;
    sortedTempoChanges: DawProjectTempoChange[];
    tempoLawChanges: TempoLawChange[];
    tempoPointsUseBeats: boolean;
};

export type ParseArrangementClipsInput = {
    arrangement: XmlQuery;
    tracks: DawProjectParsedTrack[];
    context: ParseContext;
    tempoChanges: DawProjectTempoChange[];
    tempoPointsUseBeats: boolean;
};

function createArrangementContext(input: ParseArrangementClipsInput): ArrangementParseContext {
    return {
        context: input.context,
        trackById: new Map(input.tracks.map((track) => [track.id, track] as const)),
        sortedTempoChanges: [...input.tempoChanges].sort((a, b) => a.beat - b.beat),
        tempoLawChanges: input.tempoChanges.map((change, index) => ({
            ...change,
            id: `tempo-${String(index)}-${String(change.beat)}`,
        })),
        tempoPointsUseBeats: input.tempoPointsUseBeats,
    };
}

// Seconds can be flattened with one scale only while the entire converted
// window has a constant tempo. Ramps belong to the point they start at.
function constantTempo(ctx: ArrangementParseContext, startBeat: number, endBeat: number): number | null {
    let tempo = ctx.context.tempo > 0 ? ctx.context.tempo : 120;
    let previous: DawProjectTempoChange | undefined;
    for (const change of ctx.sortedTempoChanges) {
        if (change.beat <= startBeat) {
            tempo = change.tempo;
            previous = change;
            continue;
        }
        if (previous?.curve === 'linear' && previous.tempo !== change.tempo && endBeat > previous.beat) {
            return null;
        }
        if (change.beat >= endBeat) {
            break;
        }
        if (change.tempo !== tempo) {
            return null;
        }
        previous = change;
    }
    return Number.isFinite(tempo) && tempo > 0 ? tempo : null;
}

function hasValidClipTimingAttributes(clip: XmlQuery): boolean {
    return !['time', 'duration', 'playStart', 'playStop', 'loopStart', 'loopEnd'].some(
        (attribute) => projectXmlTiming.readTimingScalar(clip, attribute, 0) === null
    );
}

function isAudioSourceOffsetOnlyClip(
    clip: XmlQuery,
    notes: ReturnType<typeof projectXmlClips.clipNotesContent>
): boolean {
    return (
        notes === null &&
        Boolean(projectXmlClips.resolveAudioAssetPath(clip)) &&
        !hasNestedClips(clip) &&
        clip.attr('duration') !== null &&
        clip.attr('playStop') === null
    );
}

function isSecondsContentClip(
    notes: ReturnType<typeof projectXmlClips.clipNotesContent>,
    contentUnit: TimelineUnit,
    audioSourceOffsetOnly: boolean
): boolean {
    return (
        (!audioSourceOffsetOnly && contentUnit === 'seconds') ||
        (notes !== null && projectXmlClips.clipNotesUnit(notes, contentUnit) === 'seconds')
    );
}

function readClipUnitAttribute(clip: XmlQuery, fallback: TimelineUnit): TimelineUnit {
    const rawUnit = clip.attr('timeUnit');
    if (rawUnit === 'beats' || rawUnit === 'seconds') {
        return rawUnit;
    }
    return fallback;
}

function noteSecondsBounds(input: {
    notes: XmlQuery;
    origin: number;
    tempo: number;
    startBeat: number;
    endBeat: number;
}): { startBeat: number; endBeat: number } {
    const { notes, origin, tempo } = input;
    let startBeat = input.startBeat;
    let endBeat = input.endBeat;
    for (const note of notes.children(NOTE)) {
        const noteTiming = projectXmlTiming.readNoteTiming(note);
        if (!projectXmlTiming.isValidMidiKey(note.attrNumber('key', -1)) || !noteTiming) {
            continue;
        }
        const noteStart = origin + projectXmlTiming.toBeats(noteTiming.start, 'seconds', tempo);
        startBeat = Math.min(startBeat, noteStart);
        endBeat = Math.max(endBeat, noteStart + projectXmlTiming.toBeats(noteTiming.duration, 'seconds', tempo));
    }
    return { startBeat, endBeat };
}

function secondsContentTempoIsConstant(
    ctx: ArrangementParseContext,
    input: {
        clip: XmlQuery;
        notes: ReturnType<typeof projectXmlClips.clipNotesContent>;
        timing: ClipTiming;
        tempo: number;
    }
): boolean {
    const { notes, timing, tempo } = input;
    const origin = timing.startBeat - timing.playStartBeat;
    let startBeat = Math.min(origin, timing.startBeat);
    let endBeat = Math.max(origin, timing.endBeat);
    if (notes && projectXmlClips.clipNotesUnit(notes, timing.contentUnit) === 'seconds') {
        const bounds = noteSecondsBounds({
            notes: notes.notes,
            origin,
            tempo,
            startBeat,
            endBeat,
        });
        startBeat = bounds.startBeat;
        endBeat = bounds.endBeat;
    }
    return constantTempo(ctx, startBeat, endBeat) === tempo;
}

function scopedTimingSecondsAreAllowed(
    ctx: ArrangementParseContext,
    unit: TimelineUnit,
    secondsContent: boolean
): boolean {
    return ctx.tempoPointsUseBeats || (unit !== 'seconds' && !secondsContent);
}

function scopedClipTiming(ctx: ArrangementParseContext, clip: XmlQuery, scope: ArrangementScope): ClipTiming | null {
    const scopeTempo = scope.tempo;
    if (scopeTempo === null) {
        return null;
    }
    if (!hasValidClipTimingAttributes(clip)) {
        return null;
    }
    const unit = readClipUnitAttribute(clip, scope.unit);
    const initialTiming = projectXmlTiming.readClipTiming({
        clip,
        parentUnit: scope.unit,
        originBeat: scope.originBeat,
        tempo: scopeTempo,
    });
    const notes = projectXmlClips.clipNotesContent(clip);
    const audioSourceOffsetOnly = isAudioSourceOffsetOnlyClip(clip, notes);
    const secondsContent = isSecondsContentClip(notes, initialTiming.contentUnit, audioSourceOffsetOnly);
    if (!scopedTimingSecondsAreAllowed(ctx, unit, secondsContent)) {
        return null;
    }
    let tempo: number | null = scopeTempo;
    if (secondsContent) {
        tempo = constantTempo(ctx, initialTiming.startBeat, initialTiming.startBeat);
    }
    if (tempo === null) {
        return null;
    }
    // A leaf media seek retains its initial-tempo representation. Content
    // windows and nested timelines still need the locally affine transform.
    let contentTempo = tempo;
    if (audioSourceOffsetOnly) {
        contentTempo = ctx.context.tempo;
    }
    const timing = projectXmlTiming.readClipTiming({
        clip,
        parentUnit: scope.unit,
        originBeat: scope.originBeat,
        tempo: scopeTempo,
        contentTempo,
    });
    if (
        unit === 'seconds' &&
        constantTempo(ctx, Math.min(scope.originBeat, timing.startBeat), Math.max(scope.originBeat, timing.endBeat)) !==
            scopeTempo
    ) {
        return null;
    }
    if (secondsContent && !secondsContentTempoIsConstant(ctx, { clip, notes, timing, tempo })) {
        return null;
    }
    return timing;
}

function hasNestedClips(node: XmlQuery): boolean {
    return node.element.getElementsByTagName(CLIP).length > 0;
}

function leafNeedsLocalTempo(clip: XmlQuery, timing: ClipTiming): boolean {
    const hasLoop = clip.attr('loopStart') !== null || clip.attr('loopEnd') !== null;
    const warps = clip.child('Warps');
    if (!warps) {
        return hasLoop && timing.contentUnit === 'seconds';
    }
    const warpTimeUnit = projectXmlTiming.readTimeUnit(warps, timing.contentUnit);
    const warpContentUnit = projectXmlTiming.readContentTimeUnit(warps, warpTimeUnit);
    const mixedWarp = warps.children('Warp').length > 0 && warpTimeUnit !== warpContentUnit;
    return (hasLoop && timing.contentUnit === 'seconds') || mixedWarp;
}

function leafVisibleTempo(ctx: ArrangementParseContext, timing: ClipTiming): number | null {
    const visibleEndBeat = timing.visibleEndBeat;
    if (
        visibleEndBeat === null ||
        !Number.isFinite(timing.startBeat) ||
        !Number.isFinite(visibleEndBeat) ||
        visibleEndBeat < timing.startBeat
    ) {
        return null;
    }
    // The source seek is represented separately. Only the visible playback
    // interval needs one affine seconds-to-beats conversion for admission.
    return constantTempo(ctx, timing.startBeat, visibleEndBeat);
}

function leafTransformTempo(ctx: ArrangementParseContext, clip: XmlQuery, timing: ClipTiming): number | null {
    if (hasNestedClips(clip)) {
        return timing.tempo;
    }
    if (!leafNeedsLocalTempo(clip, timing)) {
        return timing.tempo;
    }
    if (!ctx.tempoPointsUseBeats) {
        return null;
    }
    return leafVisibleTempo(ctx, timing);
}

function resolveTrackId(context: ParseContext, candidate: string | null): string | null {
    if (candidate === null) {
        return null;
    }
    if (context.trackIdMap.has(candidate)) {
        return context.trackIdMap.get(candidate) ?? null;
    }
    if (context.channelToTrackId.has(candidate)) {
        return context.channelToTrackId.get(candidate) ?? null;
    }
    return null;
}

function ownerRef(node: XmlQuery, inherited: string | null): string | null {
    return node.attr('track') ?? node.attr('channel') ?? inherited;
}

function consumedOwner(clip: XmlQuery, inherited: string | null): { reference: string | null; node: XmlQuery } {
    let reference = inherited;
    let node = clip;
    const notes = projectXmlClips.clipNotesContent(clip);
    const audio = clip.child(AUDIO);
    const warps = clip.child('Warps');
    const video = clip.child('Video');
    let route: (XmlQuery | null)[] = [];
    if (notes) {
        route = notes.route;
    } else if (audio) {
        route = [audio];
    } else if (warps) {
        route = [warps, warps.child(AUDIO) ?? warps.child(NOTES)];
    } else if (video) {
        route = [video];
    }
    for (const content of route) {
        if (content && (content.attr('track') !== null || content.attr('channel') !== null)) {
            reference = ownerRef(content, reference);
            node = content;
        }
    }
    return { reference, node };
}

function ownerName(context: ParseContext, reference: string | null, fallback: string): string {
    if (reference === null) {
        return fallback;
    }
    return context.trackNames.get(reference) ?? reference;
}

function timelineUnit(node: XmlQuery, inherited: TimelineUnit): TimelineUnit {
    if (node.element.tagName === 'Warps') {
        return projectXmlTiming.readContentTimeUnit(node, projectXmlTiming.readTimeUnit(node, inherited));
    }
    return projectXmlTiming.readTimeUnit(node, inherited);
}

function timelineScope(ctx: ArrangementParseContext, node: XmlQuery, scope: ArrangementScope): ArrangementScope {
    const unit = timelineUnit(node, scope.unit);
    let tempo = scope.tempo;
    if (unit === 'seconds') {
        tempo = ctx.tempoPointsUseBeats ? constantTempo(ctx, scope.originBeat, scope.originBeat) : null;
    }
    return { ...scope, unit, tempo };
}

function nestedClipTimingIsAffine(node: XmlQuery, scope: ArrangementScope, timing: ClipTiming): boolean {
    if (
        scope.visibleStartBeat !== null &&
        (scope.visibleEndBeat === null ||
            timing.startBeat < scope.visibleStartBeat ||
            Math.max(timing.endBeat, timing.startBeat + 0.25) > scope.visibleEndBeat)
    ) {
        return false;
    }
    if (hasNestedClips(node)) {
        if (
            (timing.visibleEndBeat === null && projectXmlClips.clipNotesContent(node) === null) ||
            node.attr('reference') !== null ||
            projectXmlClips.repeatsClipLoop(node, timing, timing.tempo)
        ) {
            return false;
        }
    }
    return true;
}

function isNestedWarpsOverflowing(node: XmlQuery): boolean {
    return node.element.tagName === 'Warps' && node.children('Warp').length > 0 && hasNestedClips(node);
}

function nestedTimingIsAffine(ctx: ArrangementParseContext, node: XmlQuery, scope: ArrangementScope): boolean {
    let nextScope: ArrangementScope;
    if (node.element.tagName === CLIP) {
        const timing = scopedClipTiming(ctx, node, scope);
        if (!timing) {
            return false;
        }
        if (!nestedClipTimingIsAffine(node, scope, timing)) {
            return false;
        }
        nextScope = {
            ...scope,
            unit: timing.contentUnit,
            originBeat: timing.startBeat - timing.playStartBeat,
            visibleStartBeat: timing.startBeat,
            visibleEndBeat: timing.visibleEndBeat,
            tempo: timing.tempo,
        };
    } else {
        if (isNestedWarpsOverflowing(node)) {
            return false;
        }
        nextScope = timelineScope(ctx, node, scope);
    }

    const nestedTimelines = node.children().filter((child) => hasNestedClips(child) || child.element.tagName === CLIP);
    // One rejected branch cannot invalidate an independently placeable
    // sibling. Traversal checks each branch again before publishing it.
    if (nestedTimelines.length === 0) {
        return true;
    }
    if (node.element.tagName === CLIP && projectXmlClips.clipNotesContent(node) !== null) {
        return true;
    }
    return nestedTimelines.some((child) => nestedTimingIsAffine(ctx, child, nextScope));
}

export const projectXmlArrangementTiming = {
    hasNestedClips,
    createArrangementContext,
    leafTransformTempo,
    scopedClipTiming,
    nestedTimingIsAffine,
    timelineScope,
    consumedOwner,
    ownerName,
    ownerRef,
    resolveTrackId,
};
