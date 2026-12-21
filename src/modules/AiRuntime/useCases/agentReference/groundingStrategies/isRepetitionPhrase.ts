import { readRepetitionPhrases } from './readRepetitionPhrases';

/** Whether the whole text, trimmed, is one repetition. */
export function isRepetitionPhrase(text: string): boolean {
    const trimmed = text.trim().normalize('NFKC');
    const [only, ...others] = readRepetitionPhrases(trimmed);
    return only !== undefined && others.length === 0 && only.start === 0 && only.end === trimmed.length;
}
