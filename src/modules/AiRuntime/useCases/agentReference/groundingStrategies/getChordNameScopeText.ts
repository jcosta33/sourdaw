import { escapeRegExp } from './escapeRegExp';
import { type ActionPromptScope } from './promptScope';

/**
 * Where the chord a command adds is named. A request often puts the chord after the clause that
 * carries the command ("add a chord at beat 8, F minor"), so the clause is read together with what
 * follows it up to the sentence end or the next command of the same kind, which names its own chord.
 */
export function getChordNameScopeText(prompt: string, actionScope: ActionPromptScope): string {
    const clauseStart = prompt.indexOf(actionScope.text);
    if (clauseStart < 0) {
        return actionScope.text;
    }
    const tail = prompt.slice(clauseStart + actionScope.text.length);
    const nextCommand = new RegExp(String.raw`\b${escapeRegExp(actionScope.matchedIntentPhrase)}\b`, 'iu').exec(tail);
    const sentenceEnd = /[.;!?\n]/u.exec(tail);
    const cut = Math.min(nextCommand?.index ?? tail.length, sentenceEnd?.index ?? tail.length);
    return `${actionScope.text}${tail.slice(0, cut)}`;
}
