import { type ProjectContext } from '../../models/ProjectContext';

import { blankRanges } from './blankRanges';
import { type AgentReferenceTextRange, findAgentReferenceNameSpans } from './findAgentReferenceNameSpans';
import { getProjectObjectNames } from './getProjectObjectNames';
import { escapeRegExp } from './groundingStrategies/escapeRegExp';
import { STATED_NAME_FORMS } from './readStatedNaming';

function findLiteralObjectSpans(text: string, objectName: string): AgentReferenceTextRange[] {
    if (objectName.trim().length === 0) {
        return [];
    }
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(objectName)}(?![\\p{L}\\p{N}])`, 'giu');
    return Array.from(text.matchAll(pattern), (match) => ({
        start: match.index,
        end: match.index + match[0].length,
    }));
}

function findObjectBlockingSpans(text: string, objectNames: readonly string[]): AgentReferenceTextRange[] {
    return objectNames.flatMap((objectName) => [
        ...findAgentReferenceNameSpans(text, objectName, STATED_NAME_FORMS, objectNames),
        ...findLiteralObjectSpans(text, objectName),
    ]);
}

function isStrictlyEnclosed(span: AgentReferenceTextRange, blockingSpans: readonly AgentReferenceTextRange[]): boolean {
    return blockingSpans.some(
        (other) => other.start <= span.start && span.end <= other.end && other.end - other.start > span.end - span.start
    );
}

/**
 * The text with the last occurrence of each written value blanked out: the value ("rename Kick to
 * Bass Drum") follows the target it is written to, and "rename Kick to Kick In" keeps the earlier
 * mention of the target. Written values never mask inside strictly longer project object names.
 */
export function maskWrittenValues(text: string, values: readonly string[], context: ProjectContext): string {
    if (values.length === 0) {
        return text;
    }
    const objectNames = getProjectObjectNames(context);
    return values.reduce((masked, value) => {
        const blockingSpans = findObjectBlockingSpans(masked, objectNames);
        const last = findAgentReferenceNameSpans(masked, value, STATED_NAME_FORMS, objectNames).findLast(
            (span) => !isStrictlyEnclosed(span, blockingSpans)
        );
        if (last === undefined) {
            return masked;
        }
        return blankRanges(masked, [last], ' ');
    }, text);
}
