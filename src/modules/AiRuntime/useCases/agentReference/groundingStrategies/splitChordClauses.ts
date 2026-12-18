import { type ProjectContext } from '../../../models/ProjectContext';

import { getChordVocabulary, SENTENCE_END } from './chordReaderParts';
import { escapeRegExp } from './escapeRegExp';
import { findCommandBoundary } from './findCommandBoundary';
import { longestFirst } from './longestFirst';
import { maskChordPrompt } from './maskChordPrompt';
import { maskMidiTransformPhrases } from './maskMidiTransformPhrases';
import { maskQuotedLabels } from './maskQuotedLabels';
import { type ChordClause } from './readChordClause';

const TRAILING_CONNECTIVE = /[\s,]*(?:\b(?:and|then)\b)?[\s,]*$/iu;

/** An elided chord ("an F minor chord") continues the request only straight after a bare coordinator. */
const BARE_COORDINATOR = /(?:,|\b(?:and|then))[\s,]*$/iu;

/**
 * A chord clause starts at its intent phrase ("add a chord", "add chords"), at an elided repeat ("a chord",
 * "an F minor chord"), or at an intent that names the chord in its own words ("add a C major chord").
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
    const namedChord = String.raw`an?\s+(?:${roots})(?:\s+(?:${qualities}))?\s+chords?`;
    return new RegExp(
        String.raw`\b(?:(?:add|insert|place)\s+(?:an?\s+)?chords?|a\s+chord|(?:(?:add|insert|place)\s+)?${namedChord})\b`,
        'giu'
    );
}

/**
 * Where each chord clause of the request runs: from its chord phrase to the next chord, the sentence
 * end, or the coordinator before another action's command.
 */
export function splitChordClauses(prompt: string, context: ProjectContext): ChordClause[] {
    const masked = maskQuotedLabels(prompt);
    const projectMasked = maskChordPrompt(prompt, context);
    const clauses: ChordClause[] = [];
    let previousStart: number | null = null;
    const starts: number[] = [];
    for (const match of maskMidiTransformPhrases(masked).matchAll(buildChordStart())) {
        const elided = /^an?\s/iu.test(match[0]);
        const continuesSentence =
            previousStart !== null &&
            !SENTENCE_END.test(masked.slice(previousStart, match.index)) &&
            BARE_COORDINATOR.test(masked.slice(0, match.index));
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
        const end = findCommandBoundary(projectMasked, start, sentenceEnd);
        const body = masked.slice(start, end);
        const trimmedEnd = start + body.search(TRAILING_CONNECTIVE);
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
