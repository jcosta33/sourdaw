import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { MARKER_COLOR_PRESETS, SECTION_COLORS } from '../../models/ColorPalette';
import { isValidListRestoreSlot } from '../../models/ListRestoreSlot';

type AddMarkerPayload = Extract<AppAction, { type: 'addMarker' }>['payload'];
type RemoveMarkerPayload = Extract<AppAction, { type: 'removeMarker' }>['payload'];
type AddSectionPayload = Extract<AppAction, { type: 'addSection' }>['payload'];
type RemoveSectionPayload = Extract<AppAction, { type: 'removeSection' }>['payload'];

type StringTriple = {
    id: string;
    value: string;
    expected: string | undefined;
};

const ADD_MARKER_ALLOWED = new Set([
    'beat',
    'name',
    'markerId',
    'color',
    'index',
    'beforeId',
    'afterId',
    'expectedAbsent',
]);
const REMOVE_MARKER_LEG_KEYS = ['markerId', 'expectedBeat', 'expectedName', 'expectedColor'];
const REMOVE_MARKER_ALLOWED = new Set(REMOVE_MARKER_LEG_KEYS);

const ADD_SECTION_ALLOWED = new Set([
    'startBeat',
    'endBeat',
    'name',
    'sectionId',
    'color',
    'index',
    'beforeId',
    'afterId',
    'expectedAbsent',
]);
const REMOVE_SECTION_LEG_KEYS = ['sectionId', 'expectedStartBeat', 'expectedEndBeat', 'expectedName', 'expectedColor'];
const REMOVE_SECTION_ALLOWED = new Set(REMOVE_SECTION_LEG_KEYS);

const RENAME_MARKER_KEYS = ['markerId', 'name', 'expectedName'];
const SET_MARKER_COLOR_KEYS = ['markerId', 'color', 'expectedColor'];
const RENAME_SECTION_KEYS = ['sectionId', 'name', 'expectedName'];
const SET_SECTION_COLOR_KEYS = ['sectionId', 'color', 'expectedColor'];

const RENAME_MARKER_ALLOWED = new Set(RENAME_MARKER_KEYS);
const SET_MARKER_COLOR_ALLOWED = new Set(SET_MARKER_COLOR_KEYS);
const RENAME_SECTION_ALLOWED = new Set(RENAME_SECTION_KEYS);
const SET_SECTION_COLOR_ALLOWED = new Set(SET_SECTION_COLOR_KEYS);

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): boolean {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isOptionalString(value: unknown): boolean {
    return value === undefined || typeof value === 'string';
}

function isOptionalTrue(value: unknown): boolean {
    return value === undefined || value === true;
}

function hasOnlyAllowedKeys(record: object, allowed: ReadonlySet<string>): boolean {
    return Object.keys(record).every((key) => allowed.has(key));
}

function hasExactKeys(record: object, keys: readonly string[]): boolean {
    const ownKeys = Object.keys(record);
    return ownKeys.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function isValidAddMarkerPayload(payload: AddMarkerPayload): boolean {
    if (!isFiniteNumber(payload.beat) || typeof payload.name !== 'string' || !isValidListRestoreSlot(payload)) {
        return false;
    }
    return (
        isOptionalString(payload.markerId) &&
        isOptionalString(payload.color) &&
        isOptionalTrue(payload.expectedAbsent) &&
        hasOnlyAllowedKeys(payload, ADD_MARKER_ALLOWED)
    );
}

function matchesAddMarkerInverse(forward: AddMarkerPayload, inverse: RemoveMarkerPayload): boolean {
    return (
        hasExactKeys(inverse, REMOVE_MARKER_LEG_KEYS) &&
        isNonEmptyString(forward.markerId) &&
        inverse.markerId === forward.markerId &&
        Object.is(inverse.expectedBeat, forward.beat) &&
        inverse.expectedName === forward.name &&
        inverse.expectedColor === (forward.color ?? MARKER_COLOR_PRESETS[0])
    );
}

function matchesAddMarkerRedoSlot(forward: AddMarkerPayload, redo: AddMarkerPayload): boolean {
    return (
        Object.is(redo.index, forward.index) && redo.beforeId === forward.beforeId && redo.afterId === forward.afterId
    );
}

function matchesAddMarkerRedo(
    forward: AddMarkerPayload,
    redo: AddMarkerPayload,
    inverse: RemoveMarkerPayload
): boolean {
    return (
        isValidAddMarkerPayload(redo) &&
        redo.expectedAbsent === true &&
        redo.markerId === forward.markerId &&
        Object.is(redo.beat, forward.beat) &&
        redo.name === forward.name &&
        redo.color === inverse.expectedColor &&
        matchesAddMarkerRedoSlot(forward, redo)
    );
}

function isValidAddSectionPayload(payload: AddSectionPayload): boolean {
    if (!isFiniteNumber(payload.startBeat) || !isFiniteNumber(payload.endBeat) || typeof payload.name !== 'string') {
        return false;
    }
    return (
        isValidListRestoreSlot(payload) &&
        isOptionalString(payload.sectionId) &&
        isOptionalString(payload.color) &&
        isOptionalTrue(payload.expectedAbsent) &&
        hasOnlyAllowedKeys(payload, ADD_SECTION_ALLOWED)
    );
}

function matchesAddSectionInverse(forward: AddSectionPayload, inverse: RemoveSectionPayload): boolean {
    return (
        hasExactKeys(inverse, REMOVE_SECTION_LEG_KEYS) &&
        isNonEmptyString(forward.sectionId) &&
        inverse.sectionId === forward.sectionId &&
        Object.is(inverse.expectedStartBeat, forward.startBeat) &&
        Object.is(inverse.expectedEndBeat, forward.endBeat) &&
        inverse.expectedName === forward.name &&
        inverse.expectedColor === (forward.color ?? SECTION_COLORS[0])
    );
}

function matchesAddSectionRedoSlot(forward: AddSectionPayload, redo: AddSectionPayload): boolean {
    return (
        Object.is(redo.index, forward.index) && redo.beforeId === forward.beforeId && redo.afterId === forward.afterId
    );
}

function matchesAddSectionRedo(
    forward: AddSectionPayload,
    redo: AddSectionPayload,
    inverse: RemoveSectionPayload
): boolean {
    return (
        isValidAddSectionPayload(redo) &&
        redo.expectedAbsent === true &&
        redo.sectionId === forward.sectionId &&
        Object.is(redo.startBeat, forward.startBeat) &&
        Object.is(redo.endBeat, forward.endBeat) &&
        redo.name === forward.name &&
        redo.color === inverse.expectedColor &&
        matchesAddSectionRedoSlot(forward, redo)
    );
}

function isValidRemoveMarkerForward(payload: RemoveMarkerPayload): boolean {
    return (
        isNonEmptyString(payload.markerId) &&
        (payload.expectedBeat === undefined || isFiniteNumber(payload.expectedBeat)) &&
        isOptionalString(payload.expectedName) &&
        isOptionalString(payload.expectedColor) &&
        hasOnlyAllowedKeys(payload, REMOVE_MARKER_ALLOWED)
    );
}

function matchesRemoveMarkerRestoreLeg(inverse: AddMarkerPayload, forwardId: string): boolean {
    return (
        isValidAddMarkerPayload(inverse) &&
        inverse.expectedAbsent === true &&
        isNonNegativeInteger(inverse.index) &&
        typeof inverse.color === 'string' &&
        inverse.markerId === forwardId
    );
}

function matchesRemoveMarkerForwardGuards(forward: RemoveMarkerPayload, inverse: AddMarkerPayload): boolean {
    return (
        (forward.expectedBeat === undefined || Object.is(forward.expectedBeat, inverse.beat)) &&
        (forward.expectedName === undefined || forward.expectedName === inverse.name) &&
        (forward.expectedColor === undefined || forward.expectedColor === inverse.color)
    );
}

function matchesRemoveMarkerRedo(
    forward: RemoveMarkerPayload,
    inverse: AddMarkerPayload,
    redo: RemoveMarkerPayload
): boolean {
    if (!hasExactKeys(redo, REMOVE_MARKER_LEG_KEYS) || !isFiniteNumber(redo.expectedBeat)) {
        return false;
    }
    if (typeof redo.expectedName !== 'string' || typeof redo.expectedColor !== 'string') {
        return false;
    }
    const crossLegMatches =
        redo.markerId === forward.markerId &&
        Object.is(redo.expectedBeat, inverse.beat) &&
        redo.expectedName === inverse.name &&
        redo.expectedColor === inverse.color;
    return crossLegMatches && matchesRemoveMarkerForwardGuards(forward, inverse);
}

function isValidRemoveSectionForward(payload: RemoveSectionPayload): boolean {
    if (!isNonEmptyString(payload.sectionId) || !hasOnlyAllowedKeys(payload, REMOVE_SECTION_ALLOWED)) {
        return false;
    }
    return (
        (payload.expectedStartBeat === undefined || isFiniteNumber(payload.expectedStartBeat)) &&
        (payload.expectedEndBeat === undefined || isFiniteNumber(payload.expectedEndBeat)) &&
        isOptionalString(payload.expectedName) &&
        isOptionalString(payload.expectedColor)
    );
}

function matchesRemoveSectionRestoreLeg(inverse: AddSectionPayload, forwardId: string): boolean {
    return (
        isValidAddSectionPayload(inverse) &&
        inverse.expectedAbsent === true &&
        isNonNegativeInteger(inverse.index) &&
        inverse.sectionId === forwardId
    );
}

function isCompleteRemoveSectionLeg(redo: RemoveSectionPayload): boolean {
    if (!hasExactKeys(redo, REMOVE_SECTION_LEG_KEYS)) {
        return false;
    }
    return (
        isFiniteNumber(redo.expectedStartBeat) &&
        isFiniteNumber(redo.expectedEndBeat) &&
        typeof redo.expectedName === 'string' &&
        typeof redo.expectedColor === 'string'
    );
}

function matchesRemoveSectionForwardGuards(forward: RemoveSectionPayload, inverse: AddSectionPayload): boolean {
    const startMatches =
        forward.expectedStartBeat === undefined || Object.is(forward.expectedStartBeat, inverse.startBeat);
    const endMatches = forward.expectedEndBeat === undefined || Object.is(forward.expectedEndBeat, inverse.endBeat);
    const nameMatches = forward.expectedName === undefined || forward.expectedName === inverse.name;
    const colorMatches = forward.expectedColor === undefined || forward.expectedColor === inverse.color;
    return startMatches && endMatches && nameMatches && colorMatches;
}

function matchesRemoveSectionRedo(
    forward: RemoveSectionPayload,
    inverse: AddSectionPayload,
    redo: RemoveSectionPayload
): boolean {
    if (!isCompleteRemoveSectionLeg(redo)) {
        return false;
    }
    const crossLegMatches =
        redo.sectionId === forward.sectionId &&
        Object.is(redo.expectedStartBeat, inverse.startBeat) &&
        Object.is(redo.expectedEndBeat, inverse.endBeat) &&
        redo.expectedName === inverse.name &&
        redo.expectedColor === inverse.color;
    return crossLegMatches && matchesRemoveSectionForwardGuards(forward, inverse);
}

function matchesStringTriplePair(forward: StringTriple, inverse: StringTriple, redo: StringTriple): boolean {
    return (
        inverse.id === forward.id &&
        redo.id === forward.id &&
        inverse.expected === forward.value &&
        redo.value === forward.value &&
        redo.expected === inverse.value &&
        (forward.expected === undefined || inverse.value === forward.expected)
    );
}

function isTripleLeg(record: object, keys: readonly string[], triple: StringTriple): boolean {
    return (
        hasExactKeys(record, keys) &&
        isNonEmptyString(triple.id) &&
        typeof triple.value === 'string' &&
        typeof triple.expected === 'string'
    );
}

function isUnwrittenAddMarkerForward(forward: AddMarkerPayload, redoAction: AppAction | undefined): boolean {
    return (
        redoAction === undefined &&
        forward.expectedAbsent === true &&
        (forward.markerId === undefined || forward.markerId === '')
    );
}

export function isAddMarkerSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'addMarker' || !isValidAddMarkerPayload(entry.action.payload)) {
        return false;
    }
    const forward = entry.action.payload;
    const inverseAction = entry.inverseAction;
    if (inverseAction === null) {
        return isUnwrittenAddMarkerForward(forward, entry.redoAction);
    }
    const redoAction = entry.redoAction;
    if (inverseAction.type !== 'removeMarker' || redoAction?.type !== 'addMarker') {
        return false;
    }
    return (
        matchesAddMarkerInverse(forward, inverseAction.payload) &&
        matchesAddMarkerRedo(forward, redoAction.payload, inverseAction.payload)
    );
}

export function isRemoveMarkerSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'removeMarker' || !isValidRemoveMarkerForward(entry.action.payload)) {
        return false;
    }
    const forward = entry.action.payload;
    const inverseAction = entry.inverseAction;
    if (inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const redoAction = entry.redoAction;
    if (inverseAction.type !== 'addMarker' || redoAction?.type !== 'removeMarker') {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        matchesRemoveMarkerRestoreLeg(inverse, forward.markerId) &&
        matchesRemoveMarkerRedo(forward, inverse, redoAction.payload)
    );
}

function isUnwrittenAddSectionForward(forward: AddSectionPayload, redoAction: AppAction | undefined): boolean {
    return (
        redoAction === undefined &&
        forward.expectedAbsent === true &&
        (forward.sectionId === undefined || forward.sectionId === '')
    );
}

export function isAddSectionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'addSection' || !isValidAddSectionPayload(entry.action.payload)) {
        return false;
    }
    const forward = entry.action.payload;
    const inverseAction = entry.inverseAction;
    if (inverseAction === null) {
        return isUnwrittenAddSectionForward(forward, entry.redoAction);
    }
    const redoAction = entry.redoAction;
    if (inverseAction.type !== 'removeSection' || redoAction?.type !== 'addSection') {
        return false;
    }
    return (
        matchesAddSectionInverse(forward, inverseAction.payload) &&
        matchesAddSectionRedo(forward, redoAction.payload, inverseAction.payload)
    );
}

export function isRemoveSectionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'removeSection' || !isValidRemoveSectionForward(entry.action.payload)) {
        return false;
    }
    const forward = entry.action.payload;
    const inverseAction = entry.inverseAction;
    if (inverseAction === null) {
        return entry.redoAction === undefined;
    }
    const redoAction = entry.redoAction;
    if (inverseAction.type !== 'addSection' || redoAction?.type !== 'removeSection') {
        return false;
    }
    const inverse = inverseAction.payload;
    return (
        matchesRemoveSectionRestoreLeg(inverse, forward.sectionId) &&
        matchesRemoveSectionRedo(forward, inverse, redoAction.payload)
    );
}

export function isRenameMarkerSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'renameMarker') {
        return false;
    }
    const forward = {
        id: entry.action.payload.markerId,
        value: entry.action.payload.name,
        expected: entry.action.payload.expectedName,
    };
    if (!isTripleForward(entry.action.payload, RENAME_MARKER_ALLOWED, forward)) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'renameMarker' || entry.redoAction?.type !== 'renameMarker') {
        return false;
    }
    const inv = entry.inverseAction.payload;
    const red = entry.redoAction.payload;
    const inverse = { id: inv.markerId, value: inv.name, expected: inv.expectedName };
    const redo = { id: red.markerId, value: red.name, expected: red.expectedName };
    return (
        isTripleLeg(inv, RENAME_MARKER_KEYS, inverse) &&
        isTripleLeg(red, RENAME_MARKER_KEYS, redo) &&
        matchesStringTriplePair(forward, inverse, redo)
    );
}

export function isSetMarkerColorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setMarkerColor') {
        return false;
    }
    const forward = {
        id: entry.action.payload.markerId,
        value: entry.action.payload.color,
        expected: entry.action.payload.expectedColor,
    };
    if (!isTripleForward(entry.action.payload, SET_MARKER_COLOR_ALLOWED, forward)) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'setMarkerColor' || entry.redoAction?.type !== 'setMarkerColor') {
        return false;
    }
    const inv = entry.inverseAction.payload;
    const red = entry.redoAction.payload;
    const inverse = { id: inv.markerId, value: inv.color, expected: inv.expectedColor };
    const redo = { id: red.markerId, value: red.color, expected: red.expectedColor };
    return (
        isTripleLeg(inv, SET_MARKER_COLOR_KEYS, inverse) &&
        isTripleLeg(red, SET_MARKER_COLOR_KEYS, redo) &&
        matchesStringTriplePair(forward, inverse, redo)
    );
}

export function isRenameSectionSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'renameSection') {
        return false;
    }
    const forward = {
        id: entry.action.payload.sectionId,
        value: entry.action.payload.name,
        expected: entry.action.payload.expectedName,
    };
    if (!isTripleForward(entry.action.payload, RENAME_SECTION_ALLOWED, forward)) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'renameSection' || entry.redoAction?.type !== 'renameSection') {
        return false;
    }
    const inv = entry.inverseAction.payload;
    const red = entry.redoAction.payload;
    const inverse = { id: inv.sectionId, value: inv.name, expected: inv.expectedName };
    const redo = { id: red.sectionId, value: red.name, expected: red.expectedName };
    return (
        isTripleLeg(inv, RENAME_SECTION_KEYS, inverse) &&
        isTripleLeg(red, RENAME_SECTION_KEYS, redo) &&
        matchesStringTriplePair(forward, inverse, redo)
    );
}

export function isSetSectionColorSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (entry.action.type !== 'setSectionColor') {
        return false;
    }
    const forward = {
        id: entry.action.payload.sectionId,
        value: entry.action.payload.color,
        expected: entry.action.payload.expectedColor,
    };
    if (!isTripleForward(entry.action.payload, SET_SECTION_COLOR_ALLOWED, forward)) {
        return false;
    }
    if (entry.inverseAction === null) {
        return entry.redoAction === undefined;
    }
    if (entry.inverseAction.type !== 'setSectionColor' || entry.redoAction?.type !== 'setSectionColor') {
        return false;
    }
    const inv = entry.inverseAction.payload;
    const red = entry.redoAction.payload;
    const inverse = { id: inv.sectionId, value: inv.color, expected: inv.expectedColor };
    const redo = { id: red.sectionId, value: red.color, expected: red.expectedColor };
    return (
        isTripleLeg(inv, SET_SECTION_COLOR_KEYS, inverse) &&
        isTripleLeg(red, SET_SECTION_COLOR_KEYS, redo) &&
        matchesStringTriplePair(forward, inverse, redo)
    );
}

function isTripleForward(record: object, allowed: ReadonlySet<string>, forward: StringTriple): boolean {
    return (
        hasOnlyAllowedKeys(record, allowed) &&
        isNonEmptyString(forward.id) &&
        typeof forward.value === 'string' &&
        isOptionalString(forward.expected)
    );
}
