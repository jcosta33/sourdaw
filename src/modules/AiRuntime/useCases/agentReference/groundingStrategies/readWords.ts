import { type ClauseWord } from './levelClauseTypes';
import { normalizePromptText } from './normalizePromptText';

export function readWords(text: string, inName: boolean): ClauseWord[] {
    return normalizePromptText(text)
        .split(' ')
        .filter((word) => word.length > 0)
        .map((word) => ({ kind: 'word', word, inName }));
}
