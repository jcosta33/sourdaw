import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

const RESTORE_SOLO_SAFE_KEYS = ['trackId', 'expected', 'replacement'] as const;

export function isRestoreSoloSafePayload(payload: unknown): boolean {
    if (!isRecord(payload) || Object.keys(payload).length !== RESTORE_SOLO_SAFE_KEYS.length) {
        return false;
    }
    const { trackId, expected, replacement } = payload;
    return (
        typeof trackId === 'string' &&
        trackId.length > 0 &&
        typeof expected === 'boolean' &&
        typeof replacement === 'boolean'
    );
}

export function isSetSoloSafeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'setSoloSafe' || !isRecord(action.payload)) {
        return false;
    }
    const { trackId, soloSafe } = action.payload;
    if (typeof trackId !== 'string' || trackId.length === 0 || typeof soloSafe !== 'boolean') {
        return false;
    }

    if (
        !inverseAction ||
        inverseAction.type !== 'restoreSoloSafe' ||
        !isRestoreSoloSafePayload(inverseAction.payload)
    ) {
        return false;
    }
    if (!redoAction || redoAction.type !== 'restoreSoloSafe' || !isRestoreSoloSafePayload(redoAction.payload)) {
        return false;
    }

    const inv = inverseAction.payload;
    const red = redoAction.payload;

    return (
        inv.trackId === trackId &&
        red.trackId === trackId &&
        inv.expected === soloSafe &&
        inv.replacement !== soloSafe &&
        red.expected === inv.replacement &&
        red.replacement === soloSafe
    );
}

export function isToggleSoloSafeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'toggleSoloSafe' || !isRecord(action.payload)) {
        return false;
    }
    const { trackId } = action.payload;
    if (typeof trackId !== 'string' || trackId.length === 0) {
        return false;
    }

    if (
        !inverseAction ||
        inverseAction.type !== 'restoreSoloSafe' ||
        !isRestoreSoloSafePayload(inverseAction.payload)
    ) {
        return false;
    }
    if (!redoAction || redoAction.type !== 'restoreSoloSafe' || !isRestoreSoloSafePayload(redoAction.payload)) {
        return false;
    }

    const inv = inverseAction.payload;
    const red = redoAction.payload;

    return (
        inv.trackId === trackId &&
        red.trackId === trackId &&
        inv.expected !== inv.replacement &&
        red.expected === inv.replacement &&
        red.replacement === inv.expected
    );
}
