import { type AppAction } from '#/utils/handlerContract';

import { isActionEntry, type UndoEntry } from '../models/UndoEntry';

import { getLegacyInverseReplayFailure } from './getLegacyInverseReplayFailure';
import { normalizeLegacyLoopAnchorInverse } from './normalizeLegacyLoopAnchorInverse';

function isLegacyTrimInverse(action: AppAction): boolean {
    return action.type === 'trimClipStart' && action.payload.midiOffsetBeats === undefined;
}

function isLegacyTrimEntry(entry: UndoEntry): boolean {
    return isActionEntry(entry) && entry.inverseAction !== null && isLegacyTrimInverse(entry.inverseAction);
}

function remainingInverseActions(entries: readonly UndoEntry[], throughIndex: number): AppAction[] {
    const actions: AppAction[] = [];
    for (const candidate of entries.slice(0, throughIndex + 1).reverse()) {
        if (isActionEntry(candidate) && candidate.inverseAction !== null) {
            actions.push(normalizeLegacyLoopAnchorInverse(candidate.inverseAction));
        }
    }
    return actions;
}

export type LegacyTrimUndoAuthorizer = {
    readonly hasCallbackAfterLegacyTrim: boolean;
    readonly authorizerAt: (index: number) => (() => string | null) | undefined;
};

export function createLegacyTrimUndoAuthorizer(entries: readonly UndoEntry[]): LegacyTrimUndoAuthorizer {
    const oldest = entries.findIndex(isLegacyTrimEntry);
    const hasCallbackAfterLegacyTrim =
        oldest !== -1 && entries.slice(oldest + 1).some((entry) => entry.kind === 'callback');
    return {
        hasCallbackAfterLegacyTrim,
        authorizerAt: (index: number) => {
            const entry = entries[index];
            if (oldest === -1 || index < oldest || !entry || !isActionEntry(entry) || entry.inverseAction === null) {
                return undefined;
            }
            return () => getLegacyInverseReplayFailure(remainingInverseActions(entries, index), 'undo');
        },
    };
}
