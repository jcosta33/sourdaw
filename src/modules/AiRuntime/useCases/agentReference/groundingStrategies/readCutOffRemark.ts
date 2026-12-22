import { protectionObjectForms, TRACK_KIND_NOUNS } from '../protectionObjectForms';
import { protectionSlots, type Slot } from '../readProtectionSlots';
import { refinementProtectionForms } from '../refinementProtectionForms';
import { refinementRequestReading } from '../refinementRequestReading';

import { getRetractionCues } from './getRetractionCues';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';
import { readNegatedMakeIt } from './readNegatedMakeIt';
import { normalizePromptText } from './normalizePromptText';
import { type PromptClause } from './promptScope';
import { restoreStandaloneRetractionCues } from './restoreStandaloneRetractionCues';
import { withoutEnclosedNames } from './withoutEnclosedNames';

const HEADLESS_CONNECTIVE_WORDS: ReadonlySet<string> = new Set([
    'the',
    'a',
    'an',
    'and',
    'or',
    'both',
    'my',
    'your',
    'our',
    's',
]);
const HEADLESS_LEAD_PATTERN = /^\s*(?:with\s*)?$/iu;
const HEADLESS_TOKEN_PATTERN = new RegExp(String.raw`[\p{L}\p{N}${PROJECT_REFERENCE_MASK_GLYPH}]+`, 'gu');

function isHeadlessTargetToken(token: string, index: number, tokens: readonly string[]): boolean {
    if (
        token.includes(PROJECT_REFERENCE_MASK_GLYPH) ||
        HEADLESS_CONNECTIVE_WORDS.has(token) ||
        protectionObjectForms.isControl(token) ||
        TRACK_KIND_NOUNS.has(token)
    ) {
        return true;
    }
    const previous = tokens[index - 1];
    return (token === 'of' || token === 'on') && previous !== undefined && protectionObjectForms.isControl(previous);
}

function readsHeadlessProtection(masked: string, slot: Slot): boolean {
    if (slot.completeRange === null || !HEADLESS_LEAD_PATTERN.test(masked.slice(slot.clause.start, slot.start))) {
        return false;
    }
    const target = masked.slice(slot.start, slot.end);
    if (refinementProtectionForms.readsRestOfMix(normalizePromptText(target))) {
        return true;
    }
    const tokens = Array.from(target.matchAll(HEADLESS_TOKEN_PATTERN), (match) => match[0].toLocaleLowerCase());
    return (
        tokens.some((token) => token.includes(PROJECT_REFERENCE_MASK_GLYPH)) &&
        tokens.every((token, index) => isHeadlessTargetToken(token, index, tokens))
    );
}

function readsExplicitProtection(masked: string): boolean {
    return protectionSlots.read(masked).some((slot) => {
        if (slot.lead !== null) {
            return slot.completeRange !== null;
        }
        return readsHeadlessProtection(masked, slot);
    });
}

/**
 * What a clause the splitter cut off after a level clause says about that level before its words are read
 * for a qualifier: a retraction ("forget that", "no wait") withdraws it, an exception or a protection ("but
 * not in the Bridge", "leave Snare alone") belongs to the protection readers, and any other clause is read on.
 */
export function readCutOffRemark(clause: PromptClause): 'retracts' | 'excepts' | 'other' {
    const maskedForCues = restoreStandaloneRetractionCues(clause.text, withoutEnclosedNames(clause.masked));
    const text = maskedForCues.toLocaleLowerCase();
    const cues = getRetractionCues(text);
    // A limit cut off on its own withdraws nothing here; the whole request says whether it takes the level back.
    const { complementIndexes } = readNegatedMakeIt(text, cues);
    if (cues.some((cue) => !complementIndexes.has(cue.index))) {
        return 'retracts';
    }
    if (refinementRequestReading.statesNegation(clause) || readsExplicitProtection(clause.masked)) {
        return 'excepts';
    }
    return 'other';
}
