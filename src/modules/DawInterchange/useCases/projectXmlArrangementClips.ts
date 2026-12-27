import { resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { projectXmlArrangementTiming } from './projectXmlArrangementTiming';
import { projectXmlClips } from './projectXmlClips';
import { projectXmlTiming, type ClipTiming, type TimelineUnit } from './projectXmlTiming';
import { projectXmlWarnings, type ParseContext } from './projectXmlWarnings';

import type { DawProjectMarker } from './dawProjectTypes';
import type { ArrangementParseContext, ArrangementScope } from './projectXmlArrangementTiming';
import type { XmlQuery } from './xmlHelpers';

const { AUDIO, CLIP, CLIPS, FILE, LANES, MARKER, MARKERS, NOTES } = DAW_PROJECT_XML_TAGS;

type ClipWalkFlags = {
    clipMediaHandled: boolean;
    ancestorMuted: boolean;
    insideClip: boolean;
};

type ClipWalkState = { clipIndex: number };

type ClipChildInput = {
    node: XmlQuery;
    child: XmlQuery;
    scope: ArrangementScope;
    reference: string | null;
    laneScope: ArrangementScope;
    muted: boolean;
    flags: ClipWalkFlags;
    state: ClipWalkState;
};

type BandPlacement = {
    input: ClipChildInput;
    contentOwner: { reference: string | null; node: XmlQuery };
    timing: ClipTiming;
    index: number;
};

function isTimelineLabelNode(node: XmlQuery): boolean {
    return node.element.tagName === LANES || node.element.tagName === CLIPS;
}

function isMutedChild(child: XmlQuery, ancestorMuted: boolean): boolean {
    if (ancestorMuted) {
        return true;
    }
    if (child.element.tagName !== CLIP) {
        return false;
    }
    const enabled = child.attr('enable')?.trim();
    return enabled === 'false' || enabled === '0';
}

function isReportedClipSlot(child: XmlQuery): boolean {
    return (
        (child.attrBool('hasStop', false) && child.child(CLIP) === null) ||
        Boolean(child.attr('name')?.trim()) ||
        Boolean(child.attr('color')?.trim()) ||
        Boolean(child.attr('comment')?.trim())
    );
}

function isChildMediaHandled(child: XmlQuery, node: XmlQuery): boolean {
    return child.element.tagName === CLIP || (node.element.tagName === CLIP && child.element.tagName === 'Warps');
}

function childWalkFlags(input: ClipChildInput): ClipWalkFlags {
    return {
        clipMediaHandled: isChildMediaHandled(input.child, input.node),
        ancestorMuted: input.muted,
        insideClip: input.flags.insideClip,
    };
}

function warnClip(ctx: ArrangementParseContext, node: XmlQuery, name: string, owner: string): void {
    projectXmlWarnings.warn(ctx.context, node, { kind: 'unsupported-clip', name, owner });
}

function warnAudioVideoChild(ctx: ArrangementParseContext, input: ClipChildInput): boolean {
    const tag = input.child.element.tagName;
    if (tag !== AUDIO && tag !== 'Video') {
        return false;
    }
    if (!input.flags.clipMediaHandled) {
        const name = input.child.attr('name') ?? input.child.child(FILE)?.attr('path') ?? tag;
        warnClip(
            ctx,
            input.child,
            name,
            projectXmlArrangementTiming.ownerName(ctx.context, input.reference, 'Arrangement')
        );
    }
    return true;
}

function warnMarkersChild(ctx: ArrangementParseContext, input: ClipChildInput): boolean {
    const tag = input.child.element.tagName;
    if (tag !== MARKERS && tag !== 'markers') {
        return false;
    }
    const owner = projectXmlArrangementTiming.ownerName(ctx.context, input.reference, 'Arrangement');
    for (const marker of input.child.children(MARKER)) {
        projectXmlWarnings.warn(ctx.context, marker, {
            kind: 'unsupported-element',
            name: marker.attr('name') ?? 'Marker',
            owner,
        });
    }
    return true;
}

function warnNotesChild(ctx: ArrangementParseContext, input: ClipChildInput): boolean {
    if (input.child.element.tagName !== NOTES || input.flags.insideClip) {
        return false;
    }
    const name = input.child.attr('name') ?? 'Notes';
    projectXmlWarnings.warn(ctx.context, input.child, {
        kind: 'unsupported-element',
        name,
        owner: projectXmlArrangementTiming.ownerName(ctx.context, input.reference, 'Arrangement'),
    });
    projectXmlWarnings.warnNamedDescendants(ctx.context, input.child, name);
    return true;
}

function warnUnsupportedMedia(ctx: ArrangementParseContext, input: ClipChildInput): boolean {
    if (warnAudioVideoChild(ctx, input)) {
        return true;
    }
    if (warnMarkersChild(ctx, input)) {
        return true;
    }
    if (warnNotesChild(ctx, input)) {
        return true;
    }
    return false;
}

function handleClipSlotChild(ctx: ArrangementParseContext, input: ClipChildInput): boolean {
    const { child, node } = input;
    const tag = child.element.tagName;
    const owner = projectXmlArrangementTiming.ownerName(ctx.context, input.reference, 'Arrangement');
    if (tag === 'ClipSlot' && isReportedClipSlot(child)) {
        projectXmlWarnings.warn(ctx.context, child, {
            kind: 'unsupported-element',
            name: child.attr('name') ?? 'ClipSlot stop',
            owner,
        });
    }
    if (tag === CLIP && node.element.tagName === 'ClipSlot') {
        warnClip(ctx, child, child.attr('name') ?? 'Clip', owner);
        projectXmlWarnings.warnNamedDescendants(ctx.context, child, child.attr('name') ?? 'Clip');
        return true;
    }
    if (tag === CLIP && node.element.tagName === CLIPS) {
        walkArrangementClip(ctx, input);
        return true;
    }
    return false;
}

function isUnsupportedWarpsChild(child: XmlQuery, node: XmlQuery, insideClip: boolean): boolean {
    return (
        child.element.tagName === 'Warps' &&
        ((child.children('Warp').length > 0 && projectXmlArrangementTiming.hasNestedClips(child)) ||
            (node.element.tagName !== CLIP && child.child(NOTES) !== null) ||
            (!insideClip && child.child(AUDIO) !== null))
    );
}

function warnUnsupportedWarps(ctx: ArrangementParseContext, input: ClipChildInput): boolean {
    if (!isUnsupportedWarpsChild(input.child, input.node, input.flags.insideClip)) {
        return false;
    }
    const name = input.child.attr('name') ?? 'Warps';
    warnClip(
        ctx,
        input.child,
        name,
        projectXmlArrangementTiming.ownerName(ctx.context, input.reference, 'Unassigned lane')
    );
    projectXmlWarnings.warnNamedDescendants(ctx.context, input.child, name);
    return true;
}

function walkClipChild(ctx: ArrangementParseContext, input: ClipChildInput): boolean {
    if (warnUnsupportedMedia(ctx, input)) {
        return true;
    }
    if (handleClipSlotChild(ctx, input)) {
        return true;
    }
    if (warnUnsupportedWarps(ctx, input)) {
        return true;
    }
    return false;
}

function isSourceOffsetInexact(ctx: ArrangementParseContext, clip: XmlQuery, timing: ClipTiming): boolean {
    if (
        timing.contentUnit !== 'seconds' ||
        timing.playStartBeat === 0 ||
        !projectXmlClips.resolveAudioAssetPath(clip)
    ) {
        return false;
    }
    const chartedTempo = resolveTempoAtBeat({
        changes: ctx.tempoLawChanges,
        beat: timing.startBeat,
        defaultTempo: projectXmlTiming.consumerTempo(ctx.context.tempo),
    });
    return timing.tempo !== chartedTempo;
}

function placeArrangementClip(ctx: ArrangementParseContext, placement: BandPlacement): void {
    const { input, contentOwner, timing, index } = placement;
    const targetTrackId = projectXmlArrangementTiming.resolveTrackId(ctx.context, contentOwner.reference);
    const target = targetTrackId ? ctx.trackById.get(targetTrackId) : null;
    if (!target) {
        warnClip(
            ctx,
            contentOwner.node,
            input.child.attr('name') ?? 'Clip',
            projectXmlArrangementTiming.ownerName(ctx.context, contentOwner.reference, 'Unassigned lane')
        );
        ctx.context.rejectedContents.push({ node: input.child, owner: input.child.attr('name') ?? 'Clip' });
        return;
    }
    const clip = projectXmlClips.parseClip({
        clip: input.child,
        ownerKind: target.kind,
        timing,
        transformTempo: projectXmlArrangementTiming.leafTransformTempo(ctx, input.child, timing),
        context: ctx.context,
        index,
        trackName: target.name,
        muted: input.muted,
        sourceOffsetInexact: isSourceOffsetInexact(ctx, input.child, timing),
    });
    if (clip) {
        target.clips.push(clip);
    } else {
        ctx.context.rejectedContents.push({ node: input.child, owner: input.child.attr('name') ?? 'Clip' });
    }
}

function walkArrangementClip(ctx: ArrangementParseContext, input: ClipChildInput): void {
    const index = input.state.clipIndex;
    input.state.clipIndex++;
    const contentOwner = projectXmlArrangementTiming.consumedOwner(input.child, input.reference);
    const timing = projectXmlArrangementTiming.scopedClipTiming(ctx, input.child, input.scope);
    if (!timing || !projectXmlArrangementTiming.nestedTimingIsAffine(ctx, input.child, input.scope)) {
        warnClip(
            ctx,
            input.child,
            input.child.attr('name') ?? `Clip ${String(index + 1)}`,
            projectXmlArrangementTiming.ownerName(ctx.context, contentOwner.reference, 'Unassigned lane')
        );
        projectXmlWarnings.warnNamedDescendants(ctx.context, input.child, input.child.attr('name') ?? 'Clip');
        return;
    }
    placeArrangementClip(ctx, { input, contentOwner, timing, index });
    walkClips(
        ctx,
        input.child,
        {
            ownerRef: input.reference,
            unit: timing.contentUnit,
            originBeat: timing.startBeat - timing.playStartBeat,
            visibleStartBeat: timing.startBeat,
            visibleEndBeat: timing.visibleEndBeat,
            tempo: timing.tempo,
        },
        { clipMediaHandled: true, ancestorMuted: input.muted, insideClip: true }
    );
}

function walkClips(ctx: ArrangementParseContext, node: XmlQuery, scope: ArrangementScope, flags: ClipWalkFlags): void {
    const state: ClipWalkState = { clipIndex: 0 };
    for (const child of node.children()) {
        const reference = projectXmlArrangementTiming.ownerRef(child, scope.ownerRef);
        const laneScope = projectXmlArrangementTiming.timelineScope(ctx, child, scope);
        if (isTimelineLabelNode(child)) {
            projectXmlWarnings.warnTimelineMetadata(
                ctx.context,
                child,
                projectXmlArrangementTiming.ownerName(ctx.context, reference, 'Arrangement')
            );
        }
        const input: ClipChildInput = {
            node,
            child,
            scope,
            reference,
            laneScope,
            muted: isMutedChild(child, flags.ancestorMuted),
            flags,
            state,
        };
        if (walkClipChild(ctx, input)) {
            continue;
        }
        walkClips(ctx, child, { ...laneScope, ownerRef: reference }, childWalkFlags(input));
    }
}

function parseMarkers(
    arrangement: XmlQuery,
    unit: TimelineUnit,
    tempo: number,
    context: ParseContext
): DawProjectMarker[] {
    const markers: DawProjectMarker[] = [];
    const markersNode = arrangement.child(MARKERS);
    if (!markersNode) {
        return markers;
    }
    projectXmlWarnings.warnTimelineMetadata(context, markersNode, 'Arrangement');
    for (const marker of markersNode.children(MARKER)) {
        const beat = projectXmlTiming.toBeats(marker.attrNumber('time', 0), unit, tempo);
        const name = marker.attr('name') ?? 'Marker';
        markers.push({ beat, name });
        const details: string[] = [];
        if (marker.attr('color')) {
            details.push('marker color');
        }
        if (marker.attr('comment')) {
            details.push('marker comment');
        }
        if (details.length > 0) {
            projectXmlWarnings.warn(context, marker, {
                kind: 'unsupported-element',
                name,
                owner: 'Arrangement',
                handling: 'partial',
                details,
            });
        }
        const sourceUnit = projectXmlTiming.readTimeUnit(markersNode, unit);
        if (sourceUnit === 'seconds') {
            context.secondsPositions.push({
                node: marker,
                name,
                owner: 'Arrangement',
                seconds: marker.attrNumber('time', 0),
                beat,
                detail: 'marker position',
            });
        } else if (sourceUnit !== unit && marker.attrNumber('time', 0) !== beat) {
            projectXmlWarnings.warn(context, marker, {
                kind: 'unsupported-element',
                name,
                owner: 'Arrangement',
                handling: 'partial',
                details: ['marker position'],
            });
        }
    }
    return markers;
}

export const projectXmlArrangementClips = {
    walkClips,
    parseMarkers,
};
