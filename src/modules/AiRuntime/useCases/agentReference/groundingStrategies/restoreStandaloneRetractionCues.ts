import { NAME_QUOTE_CLOSERS, NAME_QUOTE_OPENERS } from './findStatedNameSpans';
import { getRetractionCues } from './getRetractionCues';
import { PROJECT_REFERENCE_MASK_GLYPH } from './maskProjectReferences';

const OBJECT_REFERENCE_PRECEDER =
    /\b(?:named|called|the|a|an|this|that|my|your|our|turn|make|set|put|bring|move|lower|raise|drop|boost|cut|lift|dip|duck|adjust|mute|unmute|solo|unsolo|arm|disarm|pan|rename|remove|omit|exclude|excluding|skip|delete|duplicate|copy|hide|unhide|show|color|colour|bypass|enable|disable|route|assign|unassign|reorder|select|deselect|freeze|unfreeze|flatten|split|trim|nudge|glue|clear|reset|reverse|quantize|transpose|normalize|keep|leave|preserve|retain|recording|up|down|with|without|except|not|besides|than|touch|touching|change|changing|in|during|over|across|throughout|through|until|before|after|section|marker|device|lane|layer|of|on|onto|into|for|to|from|at)\s+$/iu;
const OBJECT_REFERENCE_FOLLOWER =
    /^\s+(?:track|channel|bus|return|group|vca|clip|device|section|marker|lane|layer|down|up|gain|volume|fader|level|pan|mute|solo|arm|louder|quieter|softer|higher|hotter|lower|left|right|center|centre|hard|by|to|at)\b/iu;
const STANDALONE_CUE_FOLLOWER =
    /^(?:\s*$|\s*[.!?,;:)\]'"’”\-–—/(]|\s+(?:please|thanks|thank\s+you)(?:\s*$|\s*[.!?,;:)\]'"’”\-–—/(]))/iu;

function isQuotedCue(text: string, start: number, end: number): boolean {
    const before = text[start - 1];
    const after = text[end];
    return (
        before !== undefined &&
        after !== undefined &&
        NAME_QUOTE_OPENERS.includes(before) &&
        NAME_QUOTE_CLOSERS.includes(after)
    );
}

function isActingAsObjectReference(rawText: string, maskedText: string, start: number, end: number): boolean {
    if (
        maskedText[start - 1] === PROJECT_REFERENCE_MASK_GLYPH ||
        maskedText[end] === PROJECT_REFERENCE_MASK_GLYPH ||
        isQuotedCue(rawText, start, end)
    ) {
        return true;
    }
    if (OBJECT_REFERENCE_PRECEDER.test(rawText.slice(0, start)) || OBJECT_REFERENCE_FOLLOWER.test(rawText.slice(end))) {
        return true;
    }
    return !STANDALONE_CUE_FOLLOWER.test(rawText.slice(end));
}

/**
 * Restores raw text across any retraction cue in `rawText` that object-reference masking blanked only
 * because a project object happened to share the cue's words ("turn Vocals down 2 dB, forget that"
 * beside a track called "Forget That"). References enclosed by quotes, naming/object words, verbs or
 * longer object names ("Oops Pad", "No Wait FX") remain masked.
 */
export function restoreStandaloneRetractionCues(rawText: string, maskedText: string): string {
    const characters = maskedText.split('');
    for (const cue of getRetractionCues(rawText.toLocaleLowerCase())) {
        const start = cue.index;
        const end = start + cue.text.length;
        const sliceMasked = maskedText.slice(start, end);
        if (!sliceMasked.includes(PROJECT_REFERENCE_MASK_GLYPH)) {
            continue;
        }
        if (isActingAsObjectReference(rawText, maskedText, start, end)) {
            continue;
        }
        const rawChars = rawText.slice(start, end).split('');
        characters.splice(start, rawChars.length, ...rawChars);
    }
    return characters.join('');
}
