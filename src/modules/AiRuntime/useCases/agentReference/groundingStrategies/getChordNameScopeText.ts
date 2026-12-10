import { escapeRegExp } from './escapeRegExp';
import { maskQuotedLabels } from './maskQuotedLabels';
import { type ActionPromptScope } from './promptScope';

/**
 * Where the chord a command adds is named. A request often puts the chord after the clause that
 * carries the command ("add a chord at beat 8, F minor"), so the clause is read together with what
 * follows it up to the sentence end or the next chord, which names its own root and quality.
 * Quoted names are masked, so a note letter or quality word inside a name never names the chord.
 */
export function getChordNameScopeText(prompt: string, actionScope: ActionPromptScope): string {
    const clauseStart = prompt.indexOf(actionScope.text);
    if (clauseStart < 0) {
        return maskQuotedLabels(actionScope.text);
    }
    const maskedPrompt = maskQuotedLabels(prompt);
    const clauseEnd = clauseStart + actionScope.text.length;
    const tail = maskedPrompt.slice(clauseEnd);
    const nextCommand = new RegExp(String.raw`\b${escapeRegExp(actionScope.matchedIntentPhrase)}\b`, 'iu').exec(tail);
    const nextChord = /\bchords?\b/iu.exec(tail);
    const sentenceEnd = /[.;!?\n]/u.exec(tail);
    const cut = Math.min(
        nextCommand?.index ?? tail.length,
        nextChord?.index ?? tail.length,
        sentenceEnd?.index ?? tail.length
    );
    return maskedPrompt.slice(clauseStart, clauseEnd + cut);
}
