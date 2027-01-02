import { DEFAULT_TEMPO_BPM, MAX_TEMPO, MIN_TEMPO } from '#/modules/Transport/stores';

import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { projectXmlWarnings, type ParseContext } from './projectXmlWarnings';

import type { DawProjectTempoChange, DawProjectTimeSignatureChange } from './dawProjectTypes';
import type { XmlQuery } from './xmlHelpers';

const {
    CLIP,
    LANES,
    NOTE,
    POINTS,
    REAL_POINT,
    TARGET,
    TEMPO,
    TEMPO_AUTOMATION,
    TIME_SIGNATURE,
    TIME_SIGNATURE_AUTOMATION,
    TIME_SIGNATURE_POINT,
} = DAW_PROJECT_XML_TAGS;

// Match the owning Transport tempo-map store; its model bounds are private to that module.
const MIN_TEMPO_MAP_BPM = 20;
const MAX_TEMPO_MAP_BPM = 999;

export type TimelineUnit = 'beats' | 'seconds';

export type ClipTiming = {
    startBeat: number;
    endBeat: number;
    contentUnit: TimelineUnit;
    playStartBeat: number;
    visibleDurationBeat: number | null;
    visibleEndBeat: number | null;
    tempo: number;
};

export type ClipTimingInput = {
    clip: XmlQuery;
    parentUnit: TimelineUnit;
    originBeat: number;
    tempo: number;
    contentTempo?: number;
};

function toBeats(value: number, unit: TimelineUnit, tempo: number): number {
    if (unit === 'beats') {
        return value;
    }
    const safeTempo = tempo > 0 ? tempo : 120;
    return (value / 60) * safeTempo;
}

function readUnitAttribute(raw: string | null, fallback: TimelineUnit): TimelineUnit {
    if (raw === 'beats' || raw === 'seconds') {
        return raw;
    }
    return fallback;
}

function readTimeUnit(node: XmlQuery, fallback: TimelineUnit): TimelineUnit {
    return readUnitAttribute(node.attr('timeUnit') ?? node.attr('contentTimeUnit'), fallback);
}

/** Unit of a clip's content-position attributes (`playStart`): the clip's own
 * `contentTimeUnit` when it declares one, otherwise the unit its timeline
 * positions already resolved against. */
function readContentTimeUnit(node: XmlQuery, fallback: TimelineUnit): TimelineUnit {
    return readUnitAttribute(node.attr('contentTimeUnit'), fallback);
}

type ClipDurationInput = {
    clip: XmlQuery;
    explicitDuration: string | null;
    unit: TimelineUnit;
    contentUnit: TimelineUnit;
    tempo: number;
    contentTempo: number;
};

function readClipDurationBeat(input: ClipDurationInput): number {
    const { clip, explicitDuration, unit, contentUnit, tempo, contentTempo } = input;
    let rawDuration: number;
    let durationUnit: TimelineUnit;
    let durationTempo: number;
    if (explicitDuration === null) {
        rawDuration = Math.max(0, clip.attrNumber('playStop', 0) - clip.attrNumber('playStart', 0));
        durationUnit = contentUnit;
        durationTempo = contentTempo;
    } else {
        rawDuration = clip.attrNumber('duration', 0);
        durationUnit = unit;
        durationTempo = tempo;
    }
    return toBeats(Math.max(0, rawDuration), durationUnit, durationTempo);
}

type ClipVisibleBoundsInput = ClipDurationInput & {
    playStop: string | null;
    durationBeat: number;
    startBeat: number;
    endBeat: number;
    playStartBeat: number;
};

function readClipVisibleBounds(input: ClipVisibleBoundsInput): {
    visibleDurationBeat: number | null;
    visibleEndBeat: number | null;
} {
    const {
        clip,
        explicitDuration,
        playStop,
        durationBeat,
        startBeat,
        endBeat,
        playStartBeat,
        contentUnit,
        contentTempo,
    } = input;
    if (explicitDuration === null && playStop === null) {
        return { visibleDurationBeat: null, visibleEndBeat: null };
    }
    let stopBeat: number | null = null;
    if (playStop !== null) {
        stopBeat = toBeats(clip.attrNumber('playStop', 0), contentUnit, contentTempo);
    }
    let visibleDurationBeat = durationBeat;
    if (stopBeat !== null) {
        visibleDurationBeat = Math.min(durationBeat, stopBeat - playStartBeat);
    }
    const contentOriginBeat = startBeat - playStartBeat;
    let visibleEndBeat = endBeat;
    if (stopBeat !== null) {
        visibleEndBeat = Math.min(endBeat, contentOriginBeat + stopBeat);
    }
    return { visibleDurationBeat, visibleEndBeat };
}

function readClipTiming(input: ClipTimingInput): ClipTiming {
    // A Clip's time is on its parent timeline. Its contentTimeUnit applies to
    // the timeline inside the Clip and to playStart/playStop instead.
    const { clip, parentUnit, originBeat, tempo } = input;
    const contentTempo = input.contentTempo ?? tempo;
    const unit = readUnitAttribute(clip.attr('timeUnit'), parentUnit);
    const contentUnit = readContentTimeUnit(clip, unit);
    const explicitDuration = clip.attr('duration');
    const playStop = clip.attr('playStop');
    const startBeat = originBeat + toBeats(clip.attrNumber('time', 0), unit, tempo);
    const durationBeat = readClipDurationBeat({
        clip,
        explicitDuration,
        unit,
        contentUnit,
        tempo,
        contentTempo,
    });
    const endBeat = startBeat + durationBeat;
    const playStartBeat = toBeats(clip.attrNumber('playStart', 0), contentUnit, contentTempo);
    const visible = readClipVisibleBounds({
        clip,
        explicitDuration,
        unit,
        contentUnit,
        tempo,
        contentTempo,
        playStop,
        durationBeat,
        startBeat,
        endBeat,
        playStartBeat,
    });
    return {
        startBeat,
        endBeat,
        contentUnit,
        playStartBeat,
        visibleDurationBeat: visible.visibleDurationBeat,
        visibleEndBeat: visible.visibleEndBeat,
        tempo: contentTempo,
    };
}

function consumerTempo(tempo: number): number {
    if (Number.isFinite(tempo) && tempo >= MIN_TEMPO && tempo <= MAX_TEMPO) {
        return tempo;
    }
    return DEFAULT_TEMPO_BPM;
}

function parseTransport(transport: XmlQuery | null): {
    tempo: number;
    numerator: number;
    denominator: number;
} {
    if (!transport) {
        return { tempo: 120, numerator: 4, denominator: 4 };
    }
    const tempoNode = transport.child(TEMPO);
    const tsNode = transport.child(TIME_SIGNATURE);
    const tempo = tempoNode?.attrNumber('value', DEFAULT_TEMPO_BPM) ?? DEFAULT_TEMPO_BPM;
    const numerator = tsNode?.attrNumber('numerator', 4) ?? 4;
    const denominator = tsNode?.attrNumber('denominator', 4) ?? 4;
    return { tempo, numerator, denominator };
}

function isValidMidiKey(key: number): boolean {
    return Number.isInteger(key) && key >= 0 && key <= 127;
}

function readTimingScalar(node: XmlQuery, attribute: string, fallback: number): number | null {
    const value = node.attr(attribute);
    if (value === null) {
        return fallback;
    }
    const scalar = value.trim();
    const timingScalarPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    if (timingScalarPattern.test(scalar) && Number.isFinite(Number(scalar))) {
        return Number(scalar);
    }
    return null;
}

function readNoteTiming(note: XmlQuery): { start: number; duration: number } | null {
    const start = readTimingScalar(note, 'time', 0);
    const duration = readTimingScalar(note, 'duration', 0.25);
    if (start === null || duration === null) {
        return null;
    }
    return { start, duration };
}

function parseTempoAutomation(point: XmlQuery, unit: TimelineUnit, tempo: number): DawProjectTempoChange | null {
    const time = readTimingScalar(point, 'time', 0);
    const value = readTimingScalar(point, 'value', tempo);
    if (time === null || value === null) {
        return null;
    }
    const beat = toBeats(time, unit, tempo);
    if (!Number.isFinite(beat) || beat < 0 || value < MIN_TEMPO_MAP_BPM || value > MAX_TEMPO_MAP_BPM) {
        return null;
    }
    return {
        beat,
        tempo: value,
        curve: point.attr('interpolation') === 'linear' ? 'linear' : 'instant',
    };
}

function parseTsAutomation(point: XmlQuery, unit: TimelineUnit, tempo: number): DawProjectTimeSignatureChange {
    return {
        beat: toBeats(point.attrNumber('time', 0), unit, tempo),
        numerator: point.attrNumber('numerator', 4),
        denominator: point.attrNumber('denominator', 4),
    };
}

function timeSignatureChangeHydrates(change: DawProjectTimeSignatureChange): boolean {
    const parts = [change.numerator, change.denominator];
    return (
        Number.isFinite(change.beat) &&
        change.beat >= 0 &&
        parts.every((part) => Number.isInteger(part) && part >= 1 && part <= 32)
    );
}

type MasterAutomationState = {
    tempoChanges: DawProjectTempoChange[];
    timeSignatureChanges: DawProjectTimeSignatureChange[];
    tempoPointsUseBeats: boolean;
};

function hasHydratingTempoPoints(child: XmlQuery, unit: TimelineUnit, tempo: number): boolean {
    return child.children(REAL_POINT).some((point) => parseTempoAutomation(point, unit, tempo) !== null);
}

function hasHydratingTimeSignaturePoints(child: XmlQuery, unit: TimelineUnit, tempo: number): boolean {
    return child
        .children(TIME_SIGNATURE_POINT)
        .some((point) => timeSignatureChangeHydrates(parseTsAutomation(point, unit, tempo)));
}

function appendTempoAutomationPoints(
    context: ParseContext,
    state: MasterAutomationState,
    child: XmlQuery,
    unit: TimelineUnit
): void {
    const name = child.attr('name') ?? 'Tempo automation';
    for (const point of child.children(REAL_POINT)) {
        const change = parseTempoAutomation(point, unit, context.tempo);
        if (!change) {
            projectXmlWarnings.warn(context, point, {
                kind: 'unsupported-automation',
                name,
                owner: 'Arrangement',
            });
            continue;
        }
        if (unit === 'seconds') {
            state.tempoPointsUseBeats = false;
            context.secondsPositions.push({
                node: point,
                name,
                owner: 'Arrangement',
                seconds: point.attrNumber('time', 0),
                beat: change.beat,
                detail: 'tempo position',
            });
        }
        state.tempoChanges.push(change);
    }
}

function warnUnexpectedAutomationChildren(
    context: ParseContext,
    child: XmlQuery,
    name: string,
    allowed: readonly string[]
): void {
    for (const entry of child.children()) {
        const tag = entry.element.tagName;
        if (allowed.includes(tag)) {
            continue;
        }
        projectXmlWarnings.warn(context, entry, {
            kind: 'unsupported-automation',
            name,
            owner: 'Arrangement',
        });
    }
}

function visitTempoAutomation(
    context: ParseContext,
    state: MasterAutomationState,
    child: XmlQuery,
    options: { unit: TimelineUnit; contentScope: boolean; allowPoints?: boolean }
): void {
    const { unit, contentScope, allowPoints = true } = options;
    projectXmlWarnings.warnTimelineMetadata(context, child, 'Arrangement', 'Tempo');
    const name = child.attr('name') ?? 'Tempo automation';
    if (contentScope && hasHydratingTempoPoints(child, unit, context.tempo)) {
        projectXmlWarnings.warn(context, child, {
            kind: 'unsupported-automation',
            name,
            owner: 'Arrangement',
            handling: 'partial',
            details: ['automation scope'],
        });
    }
    const unitAttr = child.attr('unit');
    if (unitAttr && unitAttr !== 'bpm') {
        projectXmlWarnings.warn(context, child, {
            kind: 'unsupported-automation',
            name,
            owner: 'Arrangement',
            handling: 'partial',
            details: ['parameter unit'],
        });
    }
    appendTempoAutomationPoints(context, state, child, unit);
    const allowed = allowPoints ? [REAL_POINT, POINTS, TARGET] : [REAL_POINT, TARGET];
    warnUnexpectedAutomationChildren(context, child, name, allowed);
}

function hasMalformedTimeSignaturePoint(point: XmlQuery): boolean {
    return ['time', 'numerator', 'denominator'].some((attribute) => readTimingScalar(point, attribute, 0) === null);
}

function appendTimeSignatureAutomationPoints(
    context: ParseContext,
    state: MasterAutomationState,
    child: XmlQuery,
    unit: TimelineUnit
): void {
    const name = child.attr('name') ?? 'Time signature automation';
    for (const point of child.children(TIME_SIGNATURE_POINT)) {
        const change = parseTsAutomation(point, unit, context.tempo);
        state.timeSignatureChanges.push(change);
        if (!timeSignatureChangeHydrates(change)) {
            projectXmlWarnings.warn(context, point, {
                kind: 'unsupported-automation',
                name,
                owner: 'Arrangement',
            });
        }
        if (hasMalformedTimeSignaturePoint(point)) {
            projectXmlWarnings.warn(context, point, {
                kind: 'unsupported-automation',
                name,
                owner: 'Arrangement',
                handling: 'partial',
                details: ['time signature value'],
            });
        }
        if (unit === 'seconds') {
            context.secondsPositions.push({
                node: point,
                name,
                owner: 'Arrangement',
                seconds: point.attrNumber('time', 0),
                beat: change.beat,
                detail: 'time signature position',
            });
        }
    }
}

function visitTimeSignatureAutomation(
    context: ParseContext,
    state: MasterAutomationState,
    child: XmlQuery,
    options: { unit: TimelineUnit; contentScope: boolean; allowPoints?: boolean }
): void {
    const { unit, contentScope, allowPoints = true } = options;
    projectXmlWarnings.warnTimelineMetadata(context, child, 'Arrangement', 'Time Signature');
    const name = child.attr('name') ?? 'Time signature automation';
    if (contentScope && hasHydratingTimeSignaturePoints(child, unit, context.tempo)) {
        projectXmlWarnings.warn(context, child, {
            kind: 'unsupported-automation',
            name,
            owner: 'Arrangement',
            handling: 'partial',
            details: ['automation scope'],
        });
    }
    appendTimeSignatureAutomationPoints(context, state, child, unit);
    const allowed = allowPoints ? [TIME_SIGNATURE_POINT, POINTS, TARGET] : [TIME_SIGNATURE_POINT, TARGET];
    warnUnexpectedAutomationChildren(context, child, name, allowed);
}

function warnOtherAutomation(
    context: ParseContext,
    child: XmlQuery,
    ownerRef: string | null,
    target: string | null
): void {
    const targetNode = child.child('Target');
    const targetName = targetNode?.attr('parameter') ?? targetNode?.attr('expression') ?? target ?? null;
    let owner = 'Arrangement';
    if (ownerRef !== null) {
        owner = context.trackNames.get(ownerRef) ?? ownerRef;
    }
    projectXmlWarnings.warn(context, child, {
        kind: 'unsupported-automation',
        name: child.attr('name') ?? targetName ?? 'Automation',
        owner,
    });
}

function automationOwnerRef(child: XmlQuery, inheritedOwner: string | null): string | null {
    return child.attr('track') ?? child.attr('channel') ?? inheritedOwner;
}

type AutomationWalkInput = {
    node: XmlQuery;
    unit: TimelineUnit;
    inheritedOwner: string | null;
    contentScope: boolean;
};

function walkAutomation(context: ParseContext, state: MasterAutomationState, input: AutomationWalkInput): void {
    for (const child of input.node.children()) {
        const childUnit = readTimeUnit(child, input.unit);
        const ownerRef = automationOwnerRef(child, input.inheritedOwner);
        const target = child.attr('target');
        const tag = child.element.tagName;
        if (tag === POINTS || tag === 'Automation') {
            if (target === 'tempo') {
                visitTempoAutomation(context, state, child, { unit: childUnit, contentScope: input.contentScope });
            } else if (target === 'timeSignature') {
                visitTimeSignatureAutomation(context, state, child, {
                    unit: childUnit,
                    contentScope: input.contentScope,
                });
            } else {
                warnOtherAutomation(context, child, ownerRef, target);
                if (tag === POINTS) {
                    continue;
                }
            }
        }
        walkAutomation(context, state, {
            node: child,
            unit: childUnit,
            inheritedOwner: ownerRef,
            contentScope: input.contentScope || tag === CLIP || tag === NOTE,
        });
    }
}

function parseMasterTrackAutomation(
    arrangement: XmlQuery,
    context: ParseContext
): {
    tempoChanges: DawProjectTempoChange[];
    timeSignatureChanges: DawProjectTimeSignatureChange[];
    tempoPointsUseBeats: boolean;
} {
    const state: MasterAutomationState = {
        tempoChanges: [],
        timeSignatureChanges: [],
        tempoPointsUseBeats: true,
    };
    const lanesRoot = arrangement.child(LANES);
    if (lanesRoot) {
        const containerUnit = readTimeUnit(lanesRoot, context.defaultTimeUnit);
        walkAutomation(context, state, {
            node: lanesRoot,
            unit: containerUnit,
            inheritedOwner: lanesRoot.attr('track') ?? lanesRoot.attr('channel') ?? null,
            contentScope: false,
        });
    }
    for (const direct of arrangement.children()) {
        const tag = direct.element.tagName;
        if (tag === TEMPO_AUTOMATION) {
            visitTempoAutomation(context, state, direct, {
                unit: readTimeUnit(direct, context.defaultTimeUnit),
                contentScope: false,
                allowPoints: false,
            });
        } else if (tag === TIME_SIGNATURE_AUTOMATION) {
            visitTimeSignatureAutomation(context, state, direct, {
                unit: readTimeUnit(direct, context.defaultTimeUnit),
                contentScope: false,
                allowPoints: false,
            });
        }
    }
    return state;
}

export const projectXmlTiming = {
    toBeats,
    readTimeUnit,
    readContentTimeUnit,
    readClipTiming,
    consumerTempo,
    parseTransport,
    isValidMidiKey,
    readTimingScalar,
    readNoteTiming,
    parseTempoAutomation,
    parseTsAutomation,
    timeSignatureChangeHydrates,
    parseMasterTrackAutomation,
};
