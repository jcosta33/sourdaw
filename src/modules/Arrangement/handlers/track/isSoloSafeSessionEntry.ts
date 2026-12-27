import { type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { isRecord } from '#/utils/structuralEquality';

const RESTORE_SOLO_SAFE_KEYS = ['trackId', 'expected', 'replacement'] as const;

type RestoreSoloSafePayload = {
    readonly trackId: string;
    readonly expected: boolean;
    readonly replacement: boolean;
};

export function isRestoreSoloSafePayload(payload: unknown): payload is RestoreSoloSafePayload {
    if (!isRecord(payload) || Object.keys(payload).length !== RESTORE_SOLO_SAFE_KEYS.length) {
        return false;
    }
    const { trackId, expected, replacement } = payload;
    return (
        typeof trackId === 'string' &&
        trackId.length > 0 &&
        typeof expected === 'boolean' &&
        typeof replacement === 'boolean' &&
        expected !== replacement
    );
}

function extractRestoreSoloSafePair(
    entry: HandlerSessionActionEntry,
    trackId: string
): { inv: RestoreSoloSafePayload; red: RestoreSoloSafePayload } | null {
    const { inverseAction, redoAction } = entry;
    if (
        inverseAction?.type !== 'restoreSoloSafe' ||
        redoAction?.type !== 'restoreSoloSafe' ||
        !isRestoreSoloSafePayload(inverseAction.payload) ||
        !isRestoreSoloSafePayload(redoAction.payload)
    ) {
        return null;
    }
    const inv = inverseAction.payload;
    const red = redoAction.payload;
    if (inv.trackId !== trackId || red.trackId !== trackId) {
        return null;
    }
    if (red.expected !== inv.replacement || red.replacement !== inv.expected) {
        return null;
    }
    return { inv, red };
}

export function isSetSoloSafeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action } = entry;
    if (action.type !== 'setSoloSafe' || !isRecord(action.payload)) {
        return false;
    }
    const { trackId, soloSafe } = action.payload;
    if (typeof trackId !== 'string' || trackId.length === 0 || typeof soloSafe !== 'boolean') {
        return false;
    }
    const pair = extractRestoreSoloSafePair(entry, trackId);
    return pair !== null && pair.inv.expected === soloSafe && pair.inv.replacement !== soloSafe;
}

export function isToggleSoloSafeSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action } = entry;
    if (action.type !== 'toggleSoloSafe' || !isRecord(action.payload)) {
        return false;
    }
    const { trackId } = action.payload;
    if (typeof trackId !== 'string' || trackId.length === 0) {
        return false;
    }
    return extractRestoreSoloSafePair(entry, trackId) !== null;
}
