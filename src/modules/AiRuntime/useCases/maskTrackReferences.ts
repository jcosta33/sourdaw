import { type ProjectContext } from '../models/ProjectContext';
import { escapeRegExp } from '../transformers/escapeRegExp';

import { readProjectObjectNames } from './projectObjectNameCensus';

function maskQuotedSpans(text: string): string {
    let result = text;
    const doubleQuoteCount = (result.match(/"/gu) ?? []).length;
    if (doubleQuoteCount > 0 && doubleQuoteCount % 2 === 0) {
        result = result.replaceAll(/"[^"]*"/gu, (match) => `"${' '.repeat(match.length - 2)}"`);
    }
    const boundarySingleQuoteCount = (result.match(/(?<![\p{L}\p{N}])'|'(?![\p{L}\p{N}])/gu) ?? []).length;
    if (boundarySingleQuoteCount > 0 && boundarySingleQuoteCount % 2 === 0) {
        result = result.replaceAll(
            /(?<![\p{L}\p{N}])'[^']*'(?![\p{L}\p{N}])/gu,
            (match) => `'${' '.repeat(match.length - 2)}'`
        );
    }
    return result;
}

function stripTrailingBoundaryPunctuation(name: string): string {
    let candidate = name.trim();
    while (candidate.length > 0) {
        const last = candidate.at(-1);
        if (last === '.' || last === '?' || last === '!') {
            candidate = candidate.slice(0, -1).trimEnd();
            continue;
        }
        if (last === ')' && !candidate.includes('(')) {
            candidate = candidate.slice(0, -1).trimEnd();
            continue;
        }
        break;
    }
    return candidate;
}

function maskExactName(text: string, name: string, fill: string): string {
    const trimmed = stripTrailingBoundaryPunctuation(name);
    if (trimmed.length === 0) {
        return text;
    }
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(trimmed)}(?![\\p{L}\\p{N}])`, 'giu');
    return text.replaceAll(pattern, (match) => fill.repeat(match.length));
}

/**
 * Masks quoted literal spans and exact project object names and IDs in text, preserving offsets.
 */
export function maskTrackReferences(prompt: string, context: ProjectContext, fill: string): string {
    const names = readProjectObjectNames(context).toSorted((left, right) => right.length - left.length);
    const unquoted = maskQuotedSpans(prompt);
    return names.reduce((masked, name) => maskExactName(masked, name, fill), unquoted);
}
