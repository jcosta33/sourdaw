import { describe, expect, it } from 'vitest';

import { readMakeItLimits } from '../readMakeItLimits';

function isBlanked(prompt: string): boolean {
    return readMakeItLimits(prompt).groundingPrompt !== prompt;
}

describe('readMakeItLimits', () => {
    it.each([
        "make it warm, don't make it louder",
        'make it warm, do not make it any louder',
        'make it warm, dont make it any more aggressive',
        'make it warm, don’t make it too bright',
        'make it warm, never make it harsh',
        'make it warm, not make it longer',
        "make it warm, don't ever make it so bright",
        "don't make it any louder but make it punchier",
        "don't make it louder, make it warm",
    ])('takes the limit out of %j', (prompt) => {
        expect(readMakeItLimits(prompt).groundingPrompt).not.toMatch(/make it (?:any |too |so )?[lahb]/iu);
        expect(isBlanked(prompt)).toBe(true);
    });

    it.each([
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
    ])('leaves %j as written', (prompt) => {
        expect(isBlanked(prompt)).toBe(false);
    });

    it.each(["don't make it louder", "actually, don't make it louder please", "don't make it louder and harsh"])(
        'leaves %j as written, since it asks for nothing but the limit',
        (prompt) => {
            expect(isBlanked(prompt)).toBe(false);
            expect(readMakeItLimits(prompt).asksOnlyForLimits).toBe(true);
        }
    );

    it('keeps the protection beside a blanked limit', () => {
        const { groundingPrompt } = readMakeItLimits("make it warm, don't make it louder and leave the vocals alone");

        expect(groundingPrompt).toContain('leave the vocals alone');
        expect(groundingPrompt).not.toContain('louder');
    });

    it.each([
        ["don't make it warm", 'warm', true],
        ["don't make it any warmer", 'warm', true],
        ["don't make it punchier", 'punchy', true],
        ["don't make it any wider", 'wide', true],
        ["don't make it warm and bright", 'bright', true],
        ["don't make it louder", 'warm', false],
        ["don't make it too warm", 'warm', false],
        ["don't make it so warm", 'warm', false],
        ["don't make it overly warm", 'warm', false],
        ["don't make it that warm", 'warm', false],
        ["don't make it any less warm", 'warm', false],
    ])('reads whether %j refuses %s as %s', (prompt, quality, refused) => {
        expect(readMakeItLimits(prompt).refusesQuality(quality)).toBe(refused);
    });
});
