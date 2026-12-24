import { type ProjectContext } from '../../models/ProjectContext';

import { escapeRegExp } from './groundingStrategies/escapeRegExp';
import { PROJECT_REFERENCE_MASK_GLYPH } from './groundingStrategies/maskProjectReferences';
import { normalizePromptText } from './groundingStrategies/normalizePromptText';
import { type ActionPromptScope } from './groundingStrategies/promptScope';
import { readExplicitProtections } from './readExplicitProtections';

function collectNamedProjectTracks(
    text: string,
    tracks: readonly { id: string; name: string }[]
): readonly string[] {
    const normalized = normalizePromptText(text);
    const evidenced = tracks.flatMap((track) => {
        const references = [normalizePromptText(track.id), normalizePromptText(track.name)]
            .filter((reference) => reference.length > 0)
            .sort((left, right) => right.length - left.length);
        const matchedReference = references.find((reference) =>
            new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(reference)}(?![\\p{L}\\p{N}])`, 'u').test(normalized)
        );
        return matchedReference === undefined ? [] : [{ id: track.id, reference: matchedReference }];
    });
    return evidenced
        .filter(
            ({ id, reference }) =>
                !evidenced.some(
                    (other) =>
                        other.id !== id &&
                        other.reference.length > reference.length &&
                        ` ${other.reference} `.includes(` ${reference} `)
                )
        )
        .map(({ id }) => id);
}

function isTrackVcaUnassignTarget(
    callName: string,
    targetRule: { argument: string },
    groundedArguments: Readonly<Record<string, unknown>>
): boolean {
    return callName === 'setTrackVca' && targetRule.argument === 'trackId' && groundedArguments.vcaTrackId === null;
}

function getUnassignTrackVcaTargetPrompt(actionScope: ActionPromptScope): string {
    const fromSeparator = /\bfrom\b/iu.exec(actionScope.masked);
    if (!fromSeparator) {
        return actionScope.text;
    }
    const leftMasked = actionScope.masked.slice(0, fromSeparator.index);
    const hasLeftTargetEvidence =
        leftMasked.includes(PROJECT_REFERENCE_MASK_GLYPH) ||
        leftMasked.replaceAll(/\b(?:please|unassign|remove|detach|unlink|clear|take|pull|drop)\b/giu, '').trim()
            .length > 0;
    return hasLeftTargetEvidence ? actionScope.text.slice(0, fromSeparator.index).trim() : actionScope.text;
}

function stripProtectedVcaClausesFromTargetPrompt(targetPrompt: string, context: ProjectContext): string {
    const vcaTracks = context.tracks.filter((track) => track.kind === 'vca');
    if (vcaTracks.length === 0) {
        return targetPrompt;
    }
    const clauses = readExplicitProtections(targetPrompt, context).resolvedTrackClauses;
    const vcaClauses = clauses.filter(
        ({ start, end }) =>
            start >= 0 && collectNamedProjectTracks(targetPrompt.slice(start, end), vcaTracks).length > 0
    );
    if (vcaClauses.length === 0) {
        return targetPrompt;
    }
    return vcaClauses.reduce(
        (text, { start, end }) => `${text.slice(0, start)}${' '.repeat(end - start)}${text.slice(end)}`,
        targetPrompt
    );
}

export const vcaTargetPromptScope = {
    collectNamedProjectTracks,
    getUnassignTrackVcaTargetPrompt,
    isTrackVcaUnassignTarget,
    stripProtectedVcaClausesFromTargetPrompt,
} as const;
