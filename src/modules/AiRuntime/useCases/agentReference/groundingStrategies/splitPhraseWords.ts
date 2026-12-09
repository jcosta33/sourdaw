import { normalizePromptText } from './normalizePromptText';

export function splitPhraseWords(phrases: Iterable<string>): string[] {
    return Array.from(phrases).flatMap((phrase) => normalizePromptText(phrase).split(' '));
}
