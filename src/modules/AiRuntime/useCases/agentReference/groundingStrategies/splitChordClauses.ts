import { type ProjectContext } from '../../../models/ProjectContext';

import { CHORD_VERBS, DIGIT_ONLY_QUALITIES, getChordVocabulary, SENTENCE_END } from './chordReaderParts';
import { escapeRegExp } from '../../../transformers/escapeRegExp';
import { findCommandBoundary } from './findCommandBoundary';
import { longestFirst } from './longestFirst';
import { maskChordPrompt } from './maskChordPrompt';
import { maskMidiTransformPhrases } from './maskMidiTransformPhrases';
import { maskQuotedLabels } from './maskQuotedLabels';
import { type ChordClause } from './readChordClause';
import { readTrailingConnective } from './readTrailingConnective';

const LEADING_CHORD_VERB = new RegExp(String.raw`^(?:${CHORD_VERBS})\s`, 'iu');

/**
 * A chord clause starts at its intent phrase ("add a chord", "add chords"), at an elided repeat ("a chord",
 * "an F minor chord"), or at an intent that names the chord in its own words ("add a C major chord",
 * "add a minor chord on D", "add G7").
 */
function buildChordStart(): RegExp {
    const { names, phrases } = getChordVocabulary();
    const roots = longestFirst(names.flat()).map(escapeRegExp).join('|');
    const qualities = longestFirst(Object.values(phrases).flat())
        .map((phrase) =>
            phrase
                .split(' ')
                .map(escapeRegExp)
                .join(String.raw`\s+`)
        )
        .join('|');
    const articleOrOne = String.raw`(?:(?:an?|one)\s+)?`;
    const rootQuality = String.raw`(?:${roots})(?:(?:\s+|[-‐])(?:${qualities}))?`;
    const namedChord = String.raw`${articleOrOne}${rootQuality}\s+chords?\b`;
    const qualityFirstChord = String.raw`${articleOrOne}(?:${qualities})(?:\s+chords?)?\s+(?:on|in)\s+(?:${roots})(?![\p{L}\p{N}#♯♭])`;
    const digitSuffixedChord = String.raw`${articleOrOne}(?:${roots})(?:${DIGIT_ONLY_QUALITIES})(?![\p{L}\p{N}#♯♭])(?:\s+chords?\b)?`;
    return new RegExp(
        String.raw`\b(?:(?:${CHORD_VERBS})\s+${articleOrOne}chords?\b|a\s+chord\b|(?:(?:${CHORD_VERBS})\s+)?(?:${namedChord}|${qualityFirstChord}|${digitSuffixedChord}))`,
        'giu'
    );
}

/**
 * Where each chord clause of the request runs: from its chord phrase to the next chord, the sentence
 * end, or the coordinator before another action's command.
 */
export function splitChordClauses(
    prompt: string,
    context: ProjectContext,
    plannedActionNames: readonly string[] = []
): ChordClause[] {
    const masked = maskQuotedLabels(prompt);
    const projectMasked = maskChordPrompt(prompt, context);
    const clauses: ChordClause[] = [];
    let previousStart: number | null = null;
    const starts: number[] = [];
    for (const match of maskMidiTransformPhrases(masked).matchAll(buildChordStart())) {
        // A verbless chord ("F minor chord", "G7") continues the request only straight after a bare coordinator.
        const elided = !LEADING_CHORD_VERB.test(match[0]);
        const continuesSentence =
            previousStart !== null &&
            !SENTENCE_END.test(masked.slice(previousStart, match.index)) &&
            readTrailingConnective(masked.slice(0, match.index)).joins;
        if (elided && !continuesSentence) {
            continue;
        }
        previousStart = match.index;
        starts.push(match.index);
    }
    for (const [index, start] of starts.entries()) {
        const nextStart = starts[index + 1] ?? masked.length;
        const sentence = SENTENCE_END.exec(masked.slice(start));
        const sentenceEnd = Math.min(nextStart, sentence === null ? masked.length : start + sentence.index);
        const end = findCommandBoundary(projectMasked, start, sentenceEnd, plannedActionNames);
        const body = masked.slice(start, end);
        const trimmedEnd = start + readTrailingConnective(body).start;
        const sentenceStart = Math.max(
            ...Array.from(masked.slice(0, start).matchAll(new RegExp(SENTENCE_END, 'gu')), (end) => end.index + 1),
            0
        );
        clauses.push({
            text: prompt.slice(start, trimmedEnd),
            masked: masked.slice(start, trimmedEnd),
            prefix: masked.slice(sentenceStart, start),
            start,
            end: trimmedEnd,
        });
    }
    return clauses;
}
