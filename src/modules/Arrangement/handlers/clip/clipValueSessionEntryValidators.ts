import { isExactClipAutomationMoveSnapshots } from '#/modules/Automation/useCases';
import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord, valuesEqual } from '#/utils/structuralEquality';

import { clampClipGain } from '../../transformers/clampClipGain';

type NudgePayload = Extract<AppAction, { type: 'nudgeClip' }>['payload'];
type SetClipGainPayload = Extract<AppAction, { type: 'setClipGain' }>['payload'];
type TrimClipEndPayload = Extract<AppAction, { type: 'trimClipEnd' }>['payload'];
type NudgePlacement = NonNullable<NudgePayload['placement']>;

const PLACEMENT_ALLOWED = new Set(['startBeat', 'endBeat', 'loopOriginBeat', 'audioLoopPassOriginBeat']);
const NUDGE_FORWARD_ALLOWED = new Set([
    'clipId',
    'beats',
    'expectedStartBeat',
    'expectedPlacement',
    'placement',
    'expectedAutomationLanes',
    'automationLanes',
]);
const NUDGE_LEG_ALLOWED = new Set([
    'clipId',
    'beats',
    'expectedPlacement',
    'placement',
    'expectedAutomationLanes',
    'automationLanes',
]);
const SET_CLIP_GAIN_ALLOWED = new Set(['clipId', 'gain', 'gainDb', 'deltaDb', 'expectedGain']);
const SET_CLIP_GAIN_LEG_KEYS = ['clipId', 'gain', 'expectedGain'];
const TRIM_END_KEYS = ['clipId', 'newEndBeat', 'expectedEndBeat'];
const TRIM_END_ALLOWED = new Set(TRIM_END_KEYS);

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isOptionalFiniteNumber(value: unknown): boolean {
    return value === undefined || isFiniteNumber(value);
}

function hasOnlyAllowedKeys(record: object, allowed: ReadonlySet<string>): boolean {
    return Object.keys(record).every((key) => allowed.has(key));
}

function hasExactKeys(record: object, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(record);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function isNudgePlacement(value: unknown): value is NudgePlacement {
    if (!isRecord(value) || !hasOnlyAllowedKeys(value, PLACEMENT_ALLOWED)) {
        return false;
    }
    return (
        isFiniteNumber(value.startBeat) &&
        isFiniteNumber(value.endBeat) &&
        isOptionalFiniteNumber(value.loopOriginBeat) &&
        isOptionalFiniteNumber(value.audioLoopPassOriginBeat)
    );
}

function samePlacement(a: NudgePlacement | undefined, b: NudgePlacement | undefined): boolean {
    if (!a || !b) {
        return false;
    }
    return (
        Object.is(a.startBeat, b.startBeat) &&
        Object.is(a.endBeat, b.endBeat) &&
        Object.is(a.loopOriginBeat, b.loopOriginBeat) &&
        Object.is(a.audioLoopPassOriginBeat, b.audioLoopPassOriginBeat)
    );
}

function hasOptionalNudgePlacements(payload: NudgePayload): boolean {
    const hasPlacement = payload.placement === undefined || isNudgePlacement(payload.placement);
    const hasExpected = payload.expectedPlacement === undefined || isNudgePlacement(payload.expectedPlacement);
    return hasPlacement && hasExpected;
}

function isValidNudgeForward(payload: NudgePayload): boolean {
    if (!isNonEmptyString(payload.clipId) || !isFiniteNumber(payload.beats)) {
        return false;
    }
    return (
        isOptionalFiniteNumber(payload.expectedStartBeat) &&
        hasOptionalNudgePlacements(payload) &&
        (payload.automationLanes === undefined || Array.isArray(payload.automationLanes)) &&
        hasOnlyAllowedKeys(payload, NUDGE_FORWARD_ALLOWED)
    );
}

function isNudgeLeg(payload: NudgePayload): boolean {
    if (!isNonEmptyString(payload.clipId) || !isFiniteNumber(payload.beats)) {
        return false;
    }
    return (
        isNudgePlacement(payload.placement) &&
        isNudgePlacement(payload.expectedPlacement) &&
        hasOnlyAllowedKeys(payload, NUDGE_LEG_ALLOWED)
    );
}

function matchesNudgeDelta(inverse: NudgePayload, redo: NudgePayload): boolean {
    const placement = inverse.placement;
    const after = redo.placement;
    if (!placement || !after) {
        return false;
    }
    return Object.is(inverse.beats, placement.startBeat - after.startBeat);
}

function matchesNudgePair(forward: NudgePayload, inverse: NudgePayload, redo: NudgePayload): boolean {
    return (
        inverse.clipId === forward.clipId &&
        redo.clipId === forward.clipId &&
        Object.is(redo.beats, forward.beats) &&
        samePlacement(inverse.placement, redo.expectedPlacement) &&
        samePlacement(redo.placement, inverse.expectedPlacement) &&
        matchesNudgeDelta(inverse, redo)
    );
}

function hasMatchingNudgeLanePresence(inverse: NudgePayload, redo: NudgePayload): boolean {
    const present = inverse.automationLanes !== undefined;
    return (
        present === (inverse.expectedAutomationLanes !== undefined) &&
        present === (redo.automationLanes !== undefined) &&
        present === (redo.expectedAutomationLanes !== undefined)
    );
}

function areExactNudgeLaneSnapshots(inverse: NudgePayload, redo: NudgePayload): boolean {
    return (
        isExactClipAutomationMoveSnapshots(inverse.automationLanes) &&
        isExactClipAutomationMoveSnapshots(inverse.expectedAutomationLanes) &&
        isExactClipAutomationMoveSnapshots(redo.automationLanes) &&
        isExactClipAutomationMoveSnapshots(redo.expectedAutomationLanes)
    );
}

function hasMatchingNudgeLanes(inverse: NudgePayload, redo: NudgePayload): boolean {
    if (!hasMatchingNudgeLanePresence(inverse, redo)) {
        return false;
    }
    if (inverse.automationLanes === undefined) {
        return true;
    }
    return (
        areExactNudgeLaneSnapshots(inverse, redo) &&
        valuesEqual(inverse.automationLanes, redo.expectedAutomationLanes) &&
        valuesEqual(inverse.expectedAutomationLanes, redo.automationLanes)
    );
}

export function isNudgeClipSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'nudgeClip' || !isValidNudgeForward(entry.action.payload)) {
        return false;
    }
    const forward = entry.action.payload;
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'nudgeClip' || entry.redoAction?.type !== 'nudgeClip') {
        return false;
    }
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    if (!isNudgeLeg(inverse) || !isNudgeLeg(redo)) {
        return false;
    }
    return matchesNudgePair(forward, inverse, redo) && hasMatchingNudgeLanes(inverse, redo);
}

function isSetClipGainForward(payload: SetClipGainPayload): boolean {
    if (!isNonEmptyString(payload.clipId) || !hasOnlyAllowedKeys(payload, SET_CLIP_GAIN_ALLOWED)) {
        return false;
    }
    return (
        isOptionalFiniteNumber(payload.gain) &&
        isOptionalFiniteNumber(payload.gainDb) &&
        isOptionalFiniteNumber(payload.deltaDb) &&
        isOptionalFiniteNumber(payload.expectedGain)
    );
}

function levelFormCount(payload: SetClipGainPayload): number {
    return (
        Number(payload.gain !== undefined) +
        Number(payload.gainDb !== undefined) +
        Number(payload.deltaDb !== undefined)
    );
}

function isClampedGain(value: unknown): boolean {
    return isFiniteNumber(value) && Object.is(value, clampClipGain(value));
}

function isSetClipGainLeg(payload: SetClipGainPayload): boolean {
    return (
        hasExactKeys(payload, SET_CLIP_GAIN_LEG_KEYS) &&
        isNonEmptyString(payload.clipId) &&
        isClampedGain(payload.gain) &&
        isClampedGain(payload.expectedGain)
    );
}

function matchesSetClipGainForwardValues(
    forward: SetClipGainPayload,
    inverse: SetClipGainPayload,
    redo: SetClipGainPayload
): boolean {
    if (levelFormCount(forward) !== 1) {
        return false;
    }
    const linearMatches = forward.gain === undefined || Object.is(redo.gain, clampClipGain(forward.gain));
    const guardMatches =
        forward.expectedGain === undefined || Object.is(inverse.gain, clampClipGain(forward.expectedGain));
    return linearMatches && guardMatches;
}

function matchesSetClipGainLegPair(
    forward: SetClipGainPayload,
    inverse: SetClipGainPayload,
    redo: SetClipGainPayload
): boolean {
    if (!isSetClipGainLeg(inverse) || !isSetClipGainLeg(redo)) {
        return false;
    }
    return (
        inverse.clipId === forward.clipId &&
        redo.clipId === forward.clipId &&
        Object.is(inverse.expectedGain, redo.gain) &&
        Object.is(redo.expectedGain, inverse.gain) &&
        matchesSetClipGainForwardValues(forward, inverse, redo)
    );
}

export function isSetClipGainSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setClipGain' || !isSetClipGainForward(entry.action.payload)) {
        return false;
    }
    const forward = entry.action.payload;
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'setClipGain' || entry.redoAction?.type !== 'setClipGain') {
        return false;
    }
    return matchesSetClipGainLegPair(forward, entry.inverseAction.payload, entry.redoAction.payload);
}

function isTrimClipEndForward(payload: TrimClipEndPayload): boolean {
    return (
        isNonEmptyString(payload.clipId) &&
        isFiniteNumber(payload.newEndBeat) &&
        isOptionalFiniteNumber(payload.expectedEndBeat) &&
        hasOnlyAllowedKeys(payload, TRIM_END_ALLOWED)
    );
}

function isTrimClipEndLeg(payload: TrimClipEndPayload): boolean {
    return (
        hasExactKeys(payload, TRIM_END_KEYS) &&
        isNonEmptyString(payload.clipId) &&
        isFiniteNumber(payload.newEndBeat) &&
        isFiniteNumber(payload.expectedEndBeat)
    );
}

function matchesTrimClipEndPair(
    forward: TrimClipEndPayload,
    inverse: TrimClipEndPayload,
    redo: TrimClipEndPayload
): boolean {
    if (inverse.clipId !== forward.clipId || redo.clipId !== forward.clipId) {
        return false;
    }
    const writtenMatches =
        Object.is(inverse.expectedEndBeat, forward.newEndBeat) ||
        Object.is(inverse.expectedEndBeat, inverse.newEndBeat);
    return (
        Object.is(inverse.newEndBeat, redo.expectedEndBeat) &&
        Object.is(redo.newEndBeat, forward.newEndBeat) &&
        writtenMatches &&
        (forward.expectedEndBeat === undefined || Object.is(inverse.newEndBeat, forward.expectedEndBeat))
    );
}

export function isTrimClipEndSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'trimClipEnd' || !isTrimClipEndForward(entry.action.payload)) {
        return false;
    }
    const forward = entry.action.payload;
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'trimClipEnd' || entry.redoAction?.type !== 'trimClipEnd') {
        return false;
    }
    const inverse = entry.inverseAction.payload;
    const redo = entry.redoAction.payload;
    return isTrimClipEndLeg(inverse) && isTrimClipEndLeg(redo) && matchesTrimClipEndPair(forward, inverse, redo);
}
