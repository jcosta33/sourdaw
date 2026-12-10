import { ARTICLES } from './classifyPromptDecibelFigures';
import { normalizePromptText } from './normalizePromptText';

/**
 * Whether a clause repeats the command before it with the verb left out: "add a chord at beat 8, F minor,
 * and a chord at beat 12". Only a phrase whose object opens on an article can be continued this way, and
 * only by a clause opening on that whole object.
 */
export function continuesElidedCommand(clauseMasked: string, intentPhrase: string): boolean {
    const objectWords = normalizePromptText(intentPhrase).split(' ').slice(1);
    if (!ARTICLES.has(objectWords[0] ?? '')) {
        return false;
    }
    const object = objectWords.join(' ');
    const clause = normalizePromptText(clauseMasked);
    return clause === object || clause.startsWith(`${object} `);
}
