import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

const REQUIRED_KEYS = ['trackId', 'vcaTrackId'] as const;
const OPTIONAL_KEYS = ['expectedVcaTrackId'] as const;

type ValidSetTrackVcaPayload = {
    trackId: string;
    vcaTrackId: string | null;
    expectedVcaTrackId?: string | null;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!isRecord(value)) {
        return false;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isNullableNonEmptyString(value: unknown): value is string | null {
    return value === null || isNonEmptyString(value);
}

function readValidPayload(value: unknown): ValidSetTrackVcaPayload | null {
    if (!isPlainRecord(value)) {
        return null;
    }
    const allowed = new Set<string>([...REQUIRED_KEYS, ...OPTIONAL_KEYS]);
    if (
        !REQUIRED_KEYS.every((key) => Object.hasOwn(value, key)) ||
        !Object.keys(value).every((key) => allowed.has(key))
    ) {
        return null;
    }
    if (!isNonEmptyString(value.trackId) || !isNullableNonEmptyString(value.vcaTrackId)) {
        return null;
    }
    if (value.vcaTrackId === value.trackId) {
        return null;
    }
    if (Object.hasOwn(value, 'expectedVcaTrackId') && value.expectedVcaTrackId !== undefined) {
        if (!isNullableNonEmptyString(value.expectedVcaTrackId)) {
            return null;
        }
        return {
            trackId: value.trackId,
            vcaTrackId: value.vcaTrackId,
            expectedVcaTrackId: value.expectedVcaTrackId,
        };
    }
    return {
        trackId: value.trackId,
        vcaTrackId: value.vcaTrackId,
    };
}

function sessionPayloadsAgree(
    forward: ValidSetTrackVcaPayload,
    inverse: ValidSetTrackVcaPayload,
    redo: ValidSetTrackVcaPayload
): boolean {
    if (inverse.trackId !== forward.trackId || redo.trackId !== forward.trackId) {
        return false;
    }
    if (inverse.expectedVcaTrackId !== forward.vcaTrackId || redo.vcaTrackId !== forward.vcaTrackId) {
        return false;
    }
    if (redo.expectedVcaTrackId !== inverse.vcaTrackId) {
        return false;
    }
    if (forward.expectedVcaTrackId !== undefined && forward.expectedVcaTrackId !== inverse.vcaTrackId) {
        return false;
    }
    return inverse.vcaTrackId !== forward.vcaTrackId;
}

export function isSetTrackVcaSessionEntry(entry: HandlerSessionActionEntry): boolean {
    if (
        entry.action.type !== 'setTrackVca' ||
        entry.inverseAction?.type !== 'setTrackVca' ||
        entry.redoAction?.type !== 'setTrackVca'
    ) {
        return false;
    }
    const forward = readValidPayload(entry.action.payload);
    const inverse = readValidPayload(entry.inverseAction.payload);
    const redo = readValidPayload(entry.redoAction.payload);
    if (!forward || !inverse || !redo) {
        return false;
    }
    return sessionPayloadsAgree(forward, inverse, redo);
}
