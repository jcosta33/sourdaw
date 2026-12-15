import { maskGlueQuotedLabels } from './maskGlueQuotedLabels';

/** Puts back each glue or join verb the project masking blanked where it opens a command. */
export function restoreGlueCommandIntents(prompt: string, maskedPrompt: string): string {
    const searchablePrompt = maskGlueQuotedLabels(prompt);
    const intentPattern =
        /(?:^|[;,\n.]|\b(?:then|and then|but)\b)\s*(?:(?:please\s+)?(?:can|could|would|will)\s+you(?:\s+please)?\s+|please\s+|(?:actually\s+)?(?:do\s+not|don['’]?t|don\s+t|dont|never)\s+)?(glue|join)\b/giu;
    let restoredPrompt = maskedPrompt;
    for (const match of searchablePrompt.matchAll(intentPattern)) {
        const intent = match[1];
        if (!intent) {
            continue;
        }
        const relativeIntentStart = match[0].toLocaleLowerCase().lastIndexOf(intent.toLocaleLowerCase());
        const intentStart = match.index + relativeIntentStart;
        restoredPrompt = `${restoredPrompt.slice(0, intentStart)}${prompt.slice(intentStart, intentStart + intent.length)}${restoredPrompt.slice(intentStart + intent.length)}`;
    }
    return restoredPrompt;
}
