import { type ActionPromptScope } from './groundingStrategies/promptScope';
import { type PromptClauseSpan } from './groundingStrategies/splitAttachedSourceClauses';
import { protectionObjectForms } from './protectionObjectForms';

type PromptClauseScope = ActionPromptScope & {
    end: number;
    start: number;
};

/**
 * A bare state or control verb coordinated with another one shares its object: "pan and solo
 * Drums" asks for both on Drums. Its own clause names only the first verb, so the scope carries the
 * coordinated clause whose first word is another control verb as well.
 */
function extendSharedObjectControlScope<Scope extends PromptClauseScope>(
    scope: Scope,
    clauses: readonly PromptClauseSpan[],
    prompt: string,
    maskedPrompt: string
): Scope {
    const bare = scope.text.trim().toLowerCase();
    if (/\s/u.test(bare) || !protectionObjectForms.isControl(bare)) {
        return scope;
    }
    const next = clauses.find((clause) => clause.start >= scope.end);
    if (next === undefined || !/^(?:and|then)$/u.test(maskedPrompt.slice(scope.end, next.start).trim())) {
        return scope;
    }
    const first = next.masked.trim().split(/\s+/u)[0]?.toLowerCase();
    if (first === undefined || !protectionObjectForms.isControl(first)) {
        return scope;
    }
    const extended = {
        ...scope,
        end: next.end,
        text: prompt.slice(scope.start, next.end),
        masked: maskedPrompt.slice(scope.start, next.end),
    };
    return extended;
}

export type TrackControlActionScope = ActionPromptScope & Partial<Pick<PromptClauseScope, 'start'>>;

function findTrackControlPromptStart(
    clauses: readonly PromptClauseSpan[],
    actionScope: TrackControlActionScope
): number {
    if (actionScope.start !== undefined) {
        const byStart = clauses.findIndex((clause) => clause.start === actionScope.start);
        if (byStart >= 0) {
            return byStart;
        }
    }
    return clauses.findIndex((clause) => clause.text === actionScope.text);
}

function getTrackControlPromptEndIndex(
    clauses: readonly PromptClauseSpan[],
    startIndex: number,
    actionScope: TrackControlActionScope
): number {
    if (actionScope.start === undefined) {
        return startIndex;
    }
    const scopeEnd = actionScope.start + actionScope.text.length;
    return Math.max(
        startIndex,
        clauses.findLastIndex((clause) => clause.end <= scopeEnd)
    );
}

export const coordinatedControlPromptScope = {
    extendSharedObjectControlScope,
    findTrackControlPromptStart,
    getTrackControlPromptEndIndex,
} as const;
