import { describe, expect, it } from 'vitest';

import { readMakeItLimits } from '../readMakeItLimits';

function isBlanked(prompt: string): boolean {
    return readMakeItLimits(prompt).groundingPrompt !== prompt;
}

describe('readMakeItLimits', () => {
    it.each([
        "make it warm, don't make it louder",
        "make it warm, don't make it louder please",
        "make it warm, don't make it louder.",
        'make it warm, don’t make it louder',
        "make it warm, don't make it any louder",
        "make it warm, don't make it louder, leave the vocals alone",
        "don't make it louder, make it warm",
        "make it brighter but don't make it harsh",
        "make it punchy, don't make it warm",
        "make it punchy, don't make it any warmer",
        'make it warm, never make it harsh',
        "make it warm, don't make it louder, never mind",
        'make it warm, do not make it any louder',
    ])('takes the limit out of %j', (prompt) => {
        expect(readMakeItLimits(prompt).groundingPrompt).not.toMatch(/(?:do not|don['’]?t|never) make it/iu);
        expect(isBlanked(prompt)).toBe(true);
    });

    it.each([
        "make it punchy, and don't forget to make it warm",
        "make it punchy, but don't be afraid to make it warm",
        'not only make it warm but also punchy',
        "why don't you make it warmer",
        'why not make it warm',
        "don't just make it warm, make it punchy",
        "make it warm don't make it louder never mind",
        "make it warm don't make it louder actually no",
        "make it warm, don't make it louder on second thought leave it unchanged",
        "make it warm, don't make it I changed my mind",
        "make it warm, don't make it louder or touch the vocals",
        "make it warm, don't make it louder & leave the vocals alone",
        "make it warm, don't make it louder than the vocals",
        'make it warm, not make it longer',
        "make it warm, don't ever make it so bright",
        "make it warm, don't make it",
        "make it warm, actually don't make it",
        "make it warm, don't make it please",
        "make it warm, don't make it now",
        "make it warm, don't make it just yet",
        "make it warm, don't make it right now",
        "make it warm, don't make it then",
        "make it warm, don't make it again",
        "make it warm, don't make it at all",
        "make it warm, don't make it after all",
        "make it warm, don't make it anymore",
        "make it warm, don't make it any more",
        "make it warm, don't make it any longer please",
        "make it warm, don't make it happen",
        "make it warm, don't make it for now",
        "make it warm, don't make it and add reverb",
        "make it warm. No, don't do it",
        'make it warm, never mind',
        "make it warm, don't make it nevermind",
        "make it warm, don't make it anyway",
        "make it warm, don't make it first",
        "make it warm, don't make it real",
        "make it warm, don't make it louder and stop",
        "make it warm, don't make it louder or harsher",
        "make it warm, don't make it louder and harsh",
        "make it warm, don't make it too bright",
        "make it warm, don't make it louder and leave the vocals alone",
        "don't make it any louder but make it punchier",
        'make it warm, dont make it any more aggressive',
    ])('reads no limit in %j', (prompt) => {
        const limits = readMakeItLimits(prompt);

        expect(limits.groundingPrompt).toBe(prompt);
        expect(limits.asksOnlyForLimits).toBe(false);
        expect(limits.refusesQuality('warm')).toBe(false);
    });

    it.each(["don't make it louder", "actually, don't make it louder please"])(
        'leaves %j as written, since it asks for nothing but the limit',
        (prompt) => {
            expect(isBlanked(prompt)).toBe(false);
            expect(readMakeItLimits(prompt).asksOnlyForLimits).toBe(true);
        }
    );

    it.each([
        ["make it warm, don't make it louder, leave the vocals alone", 'leave the vocals alone'],
        ["make it warm, don't make it louder, never mind", 'never mind'],
    ])('keeps what follows the limit in %j', (prompt, kept) => {
        const { groundingPrompt } = readMakeItLimits(prompt);

        expect(groundingPrompt).toContain(kept);
        expect(groundingPrompt).not.toContain('louder');
    });

    it.each([
        ["don't make it warm", 'warm', true],
        ["don't make it any warmer", 'warm', true],
        ["make it punchy, don't make it warm", 'warm', true],
        ["make it punchy, don't make it any warmer", 'warm', true],
        ["don't make it punchier", 'punchy', true],
        ["don't make it any wider", 'wide', true],
        ["don't make it louder", 'warm', false],
        ["don't make it too warm", 'warm', false],
        ["don't make it that warm", 'warm', false],
    ])('reads whether %j refuses %s as %s', (prompt, quality, refused) => {
        expect(readMakeItLimits(prompt).refusesQuality(quality)).toBe(refused);
    });
});
