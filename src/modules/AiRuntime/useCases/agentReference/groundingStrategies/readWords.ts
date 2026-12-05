import { type ClauseToken } from './levelClauseTypes';
import { normalizePromptText } from './normalizePromptText';

export function readWords(text: string, inName: boolean): ClauseToken[] {
    return normalizePromptText(text)
        .split(' ')
        .filter((word) => word.length > 0)
        .map((word) => ({ kind: 'word', word, inName }));
}
