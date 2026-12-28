import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { projectXmlTiming, type ClipTiming, type TimelineUnit } from './projectXmlTiming';
import { projectXmlWarnings, type ParseContext } from './projectXmlWarnings';

import type { DawProjectParsedClip, DawProjectParsedMidiNote, DawProjectParsedTrack } from './dawProjectTypes';
import type { XmlQuery } from './xmlHelpers';

const { AUDIO, CLIP, FILE, LANES, NOTE, NOTES } = DAW_PROJECT_XML_TAGS;

const LOOP_ROUNDOFF_TOLERANCE_BEATS = 1e-9;

function resolveAudioAssetPath(clip: XmlQuery): string | undefined {
    // `<Warps>` is a foreign-writer variant of `<Audio>` the writer never
    // emits, so it stays inline rather than joining the shared tag map.
    const audioNode = clip.child(AUDIO) ?? clip.child('Warps')?.child(AUDIO) ?? null;
    if (!audioNode) {
        return undefined;
    }
    const fileNode = audioNode.child(FILE);
    const path = fileNode?.attr('path') ?? audioNode.attr('file') ?? audioNode.attr('path') ?? null;
    return path ?? undefined;
}

type ClipNotesContent = { notes: XmlQuery; route: XmlQuery[] };

function clipNotesContents(clip: XmlQuery): ClipNotesContent[] {
    const contents: ClipNotesContent[] = [];
    function visit(node: XmlQuery, route: XmlQuery[]): void {
        for (const child of node.children()) {
            if (child.element.tagName === NOTES) {
                contents.push({ notes: child, route: [...route, child] });
            } else if (child.element.tagName === LANES) {
                visit(child, [...route, child]);
            }
        }
    }
    // Only Lanes transparently groups this Clip's content. Notes below child
    // Clips or Warps belong to independent timelines.
    visit(clip, []);
    return contents;
}

function clipNotesContent(clip: XmlQuery): ClipNotesContent | null {
    const contents = clipNotesContents(clip);
    return contents.length === 1 ? (contents[0] ?? null) : null;
}

function clipNotesUnit(content: ClipNotesContent, contentUnit: TimelineUnit): TimelineUnit {
    return content.route.reduce((unit, node) => projectXmlTiming.readTimeUnit(node, unit), contentUnit);
}

function repeatsClipLoop(clip: XmlQuery, timing: ClipTiming, transformTempo: number | null): boolean {
    const loopStart = clip.attr('loopStart');
    const loopEnd = clip.attr('loopEnd');
    if (loopStart === null && loopEnd === null) {
        return false;
    }
    if (loopStart === null || loopEnd === null || timing.visibleDurationBeat === null || transformTempo === null) {
        return true;
    }
    const loopStartBeat = projectXmlTiming.toBeats(clip.attrNumber('loopStart', 0), timing.contentUnit, transformTempo);
    const loopEndBeat = projectXmlTiming.toBeats(clip.attrNumber('loopEnd', 0), timing.contentUnit, transformTempo);
    const playStartBeat = projectXmlTiming.toBeats(clip.attrNumber('playStart', 0), timing.contentUnit, transformTempo);
    if (loopEndBeat <= loopStartBeat) {
        return true;
    }
    // Converted decimal endpoints can differ by a few ulps at a one-pass boundary.
    return playStartBeat + timing.visibleDurationBeat - loopEndBeat > LOOP_ROUNDOFF_TOLERANCE_BEATS;
}

function hasNonIdentityWarpPoints(clip: XmlQuery, timing: ClipTiming, transformTempo: number | null): boolean {
    const warps = clip.child('Warps');
    if (!warps) {
        return false;
    }
    const timeUnit = projectXmlTiming.readTimeUnit(warps, timing.contentUnit);
    const contentUnit = projectXmlTiming.readContentTimeUnit(warps, timeUnit);
    return warps.children('Warp').some((warp) => {
        if (transformTempo === null) {
            return true;
        }
        const time = projectXmlTiming.readTimingScalar(warp, 'time', NaN);
        const contentTime = projectXmlTiming.readTimingScalar(warp, 'contentTime', NaN);
        if (time === null || contentTime === null || !Number.isFinite(time) || !Number.isFinite(contentTime)) {
            return true;
        }
        const timeBeat = projectXmlTiming.toBeats(time, timeUnit, transformTempo);
        const contentBeat = projectXmlTiming.toBeats(contentTime, contentUnit, transformTempo);
        return !Number.isFinite(timeBeat) || !Number.isFinite(contentBeat) || Math.abs(timeBeat - contentBeat) > 1e-9;
    });
}

type ConvertedWarpPoint = { time: number; contentTime: number };

function readWarpPoint(
    point: XmlQuery,
    timeUnit: TimelineUnit,
    contentUnit: TimelineUnit,
    transformTempo: number
): ConvertedWarpPoint | null {
    const time = projectXmlTiming.readTimingScalar(point, 'time', NaN);
    const contentTime = projectXmlTiming.readTimingScalar(point, 'contentTime', NaN);
    if (time === null || contentTime === null) {
        return null;
    }
    const timeBeat = projectXmlTiming.toBeats(time, timeUnit, transformTempo);
    const contentBeat = projectXmlTiming.toBeats(contentTime, contentUnit, transformTempo);
    if (!Number.isFinite(timeBeat) || !Number.isFinite(contentBeat)) {
        return null;
    }
    return { time: timeBeat, contentTime: contentBeat };
}

function readLeafWarpPoints(
    points: XmlQuery[],
    timeUnit: TimelineUnit,
    contentUnit: TimelineUnit,
    transformTempo: number
): ConvertedWarpPoint[] | null {
    const converted: ConvertedWarpPoint[] = [];
    for (const point of points) {
        const entry = readWarpPoint(point, timeUnit, contentUnit, transformTempo);
        if (!entry) {
            return null;
        }
        const previous = converted.at(-1);
        if (previous && entry.time <= previous.time) {
            return null;
        }
        converted.push(entry);
    }
    return converted;
}

function readLeafWarpBounds(
    clip: XmlQuery,
    timing: ClipTiming,
    transformTempo: number
): { start: number; end: number } | null {
    const visibleDurationBeat = timing.visibleDurationBeat;
    if (visibleDurationBeat === null) {
        return null;
    }
    const start = projectXmlTiming.toBeats(clip.attrNumber('playStart', 0), timing.contentUnit, transformTempo);
    const end = start + visibleDurationBeat;
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
        return null;
    }
    return { start, end };
}

function warpBoundsAreValid(converted: ConvertedWarpPoint[], bounds: { start: number; end: number }): boolean {
    const first = converted[0];
    const last = converted.at(-1);
    if (!first || !last) {
        return false;
    }
    if (bounds.end < bounds.start) {
        return false;
    }
    if (bounds.start < first.time - LOOP_ROUNDOFF_TOLERANCE_BEATS) {
        return false;
    }
    return bounds.end <= last.time + LOOP_ROUNDOFF_TOLERANCE_BEATS;
}

function warpMappingIsIdentity(converted: ConvertedWarpPoint[], start: number, end: number): boolean {
    for (let index = 1; index < converted.length; index++) {
        const left = converted[index - 1];
        const right = converted[index];
        if (!left || !right) {
            return false;
        }
        if (right.time < start || left.time > end) {
            continue;
        }
        // The map is linear between points. Checking both clipped endpoints
        // proves the complete played segment, including boundaries between points.
        for (const boundary of [Math.max(start, left.time), Math.min(end, right.time)]) {
            const fraction = (boundary - left.time) / (right.time - left.time);
            const difference =
                (left.contentTime - left.time) * (1 - fraction) + (right.contentTime - right.time) * fraction;
            if (!Number.isFinite(difference) || Math.abs(difference) > LOOP_ROUNDOFF_TOLERANCE_BEATS) {
                return false;
            }
        }
    }
    return true;
}

function hasNonIdentityLeafWarp(clip: XmlQuery, timing: ClipTiming, transformTempo: number | null): boolean {
    const warps = clip.child('Warps');
    const points = warps?.children('Warp') ?? [];
    if (!warps || points.length === 0) {
        return false;
    }
    if (transformTempo === null || timing.visibleDurationBeat === null || points.length < 2) {
        return true;
    }
    const timeUnit = projectXmlTiming.readTimeUnit(warps, timing.contentUnit);
    const contentUnit = projectXmlTiming.readContentTimeUnit(warps, timeUnit);
    const converted = readLeafWarpPoints(points, timeUnit, contentUnit, transformTempo);
    if (!converted) {
        return true;
    }
    const bounds = readLeafWarpBounds(clip, timing, transformTempo);
    if (!bounds || !warpBoundsAreValid(converted, bounds)) {
        return true;
    }
    return !warpMappingIsIdentity(converted, bounds.start, bounds.end);
}

function readClipAudioFile(clip: XmlQuery): {
    audioNode: XmlQuery | null | undefined;
    isExternalAudio: boolean;
    audioAssetMode: 'embed' | 'reference';
} {
    const audioNode = clip.child(AUDIO) ?? clip.child('Warps')?.child(AUDIO);
    const isExternalAudio = Boolean(audioNode?.child(FILE)?.attrBool('external', false));
    return {
        audioNode,
        isExternalAudio,
        audioAssetMode: isExternalAudio ? 'reference' : 'embed',
    };
}

type ParseNotesInput = {
    notes: XmlQuery;
    unit: TimelineUnit;
    context: ParseContext;
    clipName: string;
    tempo: number;
};

function notePartialDetails(note: XmlQuery): string[] {
    const details: string[] = [];
    if (note.attrNumber('channel', 0) !== 0) {
        details.push('MIDI channel');
    }
    if (note.attr('rel') !== null) {
        details.push('release velocity');
    }
    if (note.attr('name') !== null) {
        details.push('note name');
    }
    if (note.children().length > 0) {
        details.push('note expression');
    }
    return details;
}

function parseNotesNode(input: ParseNotesInput): DawProjectParsedMidiNote[] {
    const { notes, unit, context, clipName, tempo } = input;
    const result: DawProjectParsedMidiNote[] = [];
    for (const note of notes.children(NOTE)) {
        const key = note.attrNumber('key', -1);
        const timing = projectXmlTiming.readNoteTiming(note);
        if (!projectXmlTiming.isValidMidiKey(key) || !timing) {
            projectXmlWarnings.warn(context, note, {
                kind: 'invalid-note',
                name: note.attr('name') ?? `key ${note.attr('key') ?? 'missing'}`,
                owner: clipName,
            });
            continue;
        }
        const details = notePartialDetails(note);
        if (details.length > 0) {
            projectXmlWarnings.warn(context, note, {
                kind: 'unsupported-element',
                name: note.attr('name') ?? `key ${String(key)}`,
                owner: clipName,
                handling: 'partial',
                details,
            });
        }
        if (note.children().length > 0) {
            projectXmlWarnings.warnNamedDescendants(context, note, note.attr('name') ?? `key ${String(key)}`);
        }
        const velRaw = note.attrNumber('vel', 0.787);
        result.push({
            pitch: key,
            startBeat: projectXmlTiming.toBeats(timing.start, unit, tempo),
            duration: projectXmlTiming.toBeats(timing.duration, unit, tempo),
            velocity: Math.round(Math.max(0, Math.min(1, velRaw)) * 127),
        });
    }
    return result;
}

type ParseClipInput = {
    clip: XmlQuery;
    ownerKind: DawProjectParsedTrack['kind'];
    timing: ClipTiming;
    transformTempo: number | null;
    context: ParseContext;
    index: number;
    trackName: string;
    muted: boolean;
    sourceOffsetInexact: boolean;
};

type ClipIdentity = {
    id: string;
    source: { sourceId?: string; sourceOrder: number | undefined };
    name: string;
};

function readClipIdentity(clip: XmlQuery, index: number, context: ParseContext): ClipIdentity {
    return {
        id: `clip-${crypto.randomUUID()}`,
        source: { sourceId: clip.attr('id') ?? undefined, sourceOrder: context.elementOrder.get(clip.element) },
        name: clip.attr('name') ?? `Clip ${String(index + 1)}`,
    };
}

function hasUnsupportedWarp(clip: XmlQuery, timing: ClipTiming, transformTempo: number | null): boolean {
    if (clip.element.getElementsByTagName(CLIP).length > 0) {
        return hasNonIdentityWarpPoints(clip, timing, transformTempo);
    }
    return hasNonIdentityLeafWarp(clip, timing, transformTempo);
}

function readClipPartialDetails(input: ParseClipInput, isExternalAudio: boolean): string[] {
    const { clip } = input;
    const partialDetails: string[] = [];
    if (clip.attr('reference') !== null) {
        partialDetails.push('referenced content');
    }
    if (clip.attrNumber('fadeInTime', 0) !== 0 || clip.attrNumber('fadeOutTime', 0) !== 0) {
        partialDetails.push('fade');
    }
    if (input.sourceOffsetInexact) {
        partialDetails.push('source offset');
    }
    if (clip.attr('color')) {
        partialDetails.push('clip color');
    }
    if (clip.attr('comment')) {
        partialDetails.push('clip comment');
    }
    if (isExternalAudio) {
        partialDetails.push('external audio reference');
    }
    return partialDetails;
}

function singleNotesContent(contents: ClipNotesContent[]): ClipNotesContent | null {
    if (contents.length === 1) {
        return contents[0] ?? null;
    }
    return null;
}

function clipMaterialContent(clip: XmlQuery, notesContent: ClipNotesContent | null): boolean {
    return (
        Boolean(resolveAudioAssetPath(clip)) ||
        clip.attr('reference') !== null ||
        (notesContent !== null && notesContent.notes.children(NOTE).length > 0)
    );
}

function clipExtentDefaulted(clip: XmlQuery, timing: ClipTiming, materialContent: boolean): boolean {
    return (
        clip.attr('duration') === null &&
        clip.attr('playStop') === null &&
        clip.element.getElementsByTagName(CLIP).length === 0 &&
        materialContent &&
        timing.endBeat < timing.startBeat + 0.25
    );
}

function readNotesTimelineDetails(notes: XmlQuery, clipName: string): { name: string; details: string[] } {
    const notesName = notes.attr('name');
    const details: string[] = [];
    if (notesName && notesName !== clipName) {
        details.push('timeline name');
    }
    if (notes.attr('color')) {
        details.push('timeline color');
    }
    if (notes.attr('comment')) {
        details.push('timeline comment');
    }
    return { name: notesName ?? 'Notes', details };
}

function warnNotesTimeline(
    context: ParseContext,
    notesContent: ClipNotesContent,
    name: string,
    trackName: string
): void {
    const timeline = readNotesTimelineDetails(notesContent.notes, name);
    if (timeline.details.length > 0) {
        projectXmlWarnings.warn(context, notesContent.notes, {
            kind: 'unsupported-element',
            name: timeline.name,
            owner: `${trackName} / ${name}`,
            handling: 'partial',
            details: timeline.details,
        });
    }
}

function warnClipPartial(
    context: ParseContext,
    clip: XmlQuery,
    input: { name: string; trackName: string; partialDetails: string[] }
): void {
    const { name, trackName, partialDetails } = input;
    if (partialDetails.length > 0) {
        projectXmlWarnings.warn(context, clip, {
            kind: 'unsupported-element',
            name,
            owner: trackName,
            handling: 'partial',
            details: partialDetails,
        });
    }
}

function warnAudioTimeline(
    context: ParseContext,
    clip: XmlQuery,
    input: { audioNode: XmlQuery | null | undefined; name: string; trackName: string }
): void {
    const { audioNode, name, trackName } = input;
    if (audioNode) {
        projectXmlWarnings.warnTimelineMetadata(context, audioNode, `${trackName} / ${name}`, name);
        if (audioNode.attr('algorithm')?.trim()) {
            projectXmlWarnings.warn(context, audioNode, {
                kind: 'unsupported-element',
                name: audioNode.attr('name') ?? 'Audio',
                owner: `${trackName} / ${name}`,
                handling: 'partial',
                details: ['warp algorithm setting'],
            });
        }
    }
    const warps = clip.child('Warps');
    if (warps) {
        projectXmlWarnings.warnTimelineMetadata(context, warps, `${trackName} / ${name}`, name);
    }
}

function warnUnsupportedClipKind(input: ParseClipInput, name: string): boolean {
    const { clip, context, trackName } = input;
    const video = clip.child('Video');
    if (video) {
        projectXmlWarnings.warn(context, video, {
            kind: 'unsupported-clip',
            name: video.child(FILE)?.attr('path') ?? name,
            owner: trackName,
        });
        return true;
    }
    if (clip.child('Warps')?.child(NOTES)) {
        projectXmlWarnings.warn(context, clip, { kind: 'unsupported-clip', name, owner: trackName });
        return true;
    }
    return false;
}

function parseClip(input: ParseClipInput): DawProjectParsedClip | null {
    const { clip, context, trackName, timing, ownerKind, muted, index } = input;
    const { id, source, name } = readClipIdentity(clip, index, context);
    const { audioNode, isExternalAudio, audioAssetMode } = readClipAudioFile(clip);

    if (repeatsClipLoop(clip, timing, input.transformTempo) || hasUnsupportedWarp(clip, timing, input.transformTempo)) {
        projectXmlWarnings.warn(context, clip, { kind: 'unsupported-clip', name, owner: trackName });
        return null;
    }

    const partialDetails = readClipPartialDetails(input, isExternalAudio);
    // `playStart` is where the clip starts reading its media, in content time.
    // Kept whenever it differs from the default 0 — negative is the slip of a
    // clip left of its media start.
    const playStart = timing.playStartBeat !== 0 ? { playStartBeat: timing.playStartBeat } : {};
    const clipBase = {
        id,
        ...source,
        name,
        startBeat: timing.startBeat,
        endBeat: Math.max(timing.endBeat, timing.startBeat + 0.25),
        muted,
    };

    const notesContents = clipNotesContents(clip);
    const notesContent = singleNotesContent(notesContents);
    const materialContent = clipMaterialContent(clip, notesContent);
    if (clipExtentDefaulted(clip, timing, materialContent)) {
        partialDetails.push('clip extent defaulted');
    }
    if (!notesContent && notesContents.length > 1) {
        projectXmlWarnings.warn(context, clip, { kind: 'unsupported-clip', name, owner: trackName });
        return null;
    }

    if (notesContent) {
        warnNotesTimeline(context, notesContent, name, trackName);
        warnClipPartial(context, clip, { name, trackName, partialDetails });
        return {
            ...clipBase,
            type: 'midi',
            // Notes are clip content: per the DAWproject Reference,
            // contentTimeUnit governs the content while `time` and `duration`
            // stay in the timeline unit. A Notes `timeUnit` attribute still
            // wins via readTimeUnit.
            notes: parseNotesNode({
                notes: notesContent.notes,
                unit: clipNotesUnit(notesContent, timing.contentUnit),
                context,
                clipName: `${trackName} / ${name}`,
                tempo: timing.tempo,
            }),
            ...playStart,
        };
    }

    const assetPath = resolveAudioAssetPath(clip);
    if (assetPath) {
        warnAudioTimeline(context, clip, { audioNode, name, trackName });
        warnClipPartial(context, clip, { name, trackName, partialDetails });
        return {
            ...clipBase,
            type: 'audio',
            audioAssetPath: assetPath,
            audioAssetMode,
            ...playStart,
        };
    }

    if (warnUnsupportedClipKind(input, name)) {
        return null;
    }
    if (ownerKind === 'midi') {
        warnClipPartial(context, clip, { name, trackName, partialDetails });
        return { ...clipBase, type: 'midi', notes: [], ...playStart };
    }

    projectXmlWarnings.warn(context, clip, { kind: 'unsupported-clip', name, owner: trackName });
    return null;
}

export const projectXmlClips = {
    clipNotesContent,
    clipNotesUnit,
    resolveAudioAssetPath,
    repeatsClipLoop,
    hasNonIdentityWarpPoints,
    hasNonIdentityLeafWarp,
    parseNotesNode,
    parseClip,
};
