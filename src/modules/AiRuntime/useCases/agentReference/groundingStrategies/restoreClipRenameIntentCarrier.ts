import { scanPromptQuotedText } from '../../../transformers/promptParser/promptQuotedText';

import { getPromptClauses } from './getPromptClauses';

/** Puts back the `clip` of a clause opening with "rename the clip", which the project masking blanked. */
export function restoreClipRenameIntentCarrier(prompt: string, maskedPrompt: string): string {
    const quoteScan = scanPromptQuotedText(prompt);
    if (!quoteScan.complete) {
        return maskedPrompt;
    }

    let restoredPrompt = maskedPrompt;
    for (const clause of getPromptClauses(prompt, quoteScan.maskedText)) {
        const carrier = /^\s*rename\s+(?:the\s+)?clip(?=\s|$)/iu.exec(clause.masked);
        if (!carrier) {
            continue;
        }
        const carrierClipOffset = carrier[0].toLocaleLowerCase().lastIndexOf('clip');
        const start = clause.start + carrierClipOffset;
        const end = start + 'clip'.length;
        restoredPrompt = `${restoredPrompt.slice(0, start)}${prompt.slice(start, end)}${restoredPrompt.slice(end)}`;
    }
    return restoredPrompt;
}
