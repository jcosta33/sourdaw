import { describe, expect, it } from 'vitest';

import { blankMakeItLimits } from '../readMakeItLimits';

const CANCELLATION = /(?:do not|don['’]?t|never) make it/iu;

describe('blankMakeItLimits', () => {
    it.each([
        "make it warm, don't make it louder",
        "make it warm, don't make it any louder",
        "make it warm, don't make it louder please",
        "make it warm, don't make it any louder please",
        "make it punchy, don't make it louder",
        "make it warm, don't make it louder.",
        'make it warm, don’t make it louder',
        'make it warm, do not make it louder',
        'make it warm, never make it louder',
        "don't make it louder, make it warm",
    ])('blanks the limit in %j and keeps the length', (prompt) => {
        const blanked = blankMakeItLimits(prompt);

        expect(blanked).not.toMatch(CANCELLATION);
        expect(blanked).toHaveLength(prompt.length);
    });

    it.each([
        ["make it warm, don't make it louder, leave the vocals alone", 'leave the vocals alone'],
        ["make it warm, don't make it louder, stop", 'stop'],
        ["make it warm, don't make it louder, nevermind", 'nevermind'],
        ["make it warm, don't make it louder, cancel", 'cancel'],
        ["make it warm, don't make it louder, never mind", 'never mind'],
    ])('blanks only the limit in %j, keeping the words after it', (prompt, kept) => {
        const blanked = blankMakeItLimits(prompt);

        expect(blanked).toContain(kept);
        expect(blanked).not.toMatch(CANCELLATION);
        expect(blanked).toHaveLength(prompt.length);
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
        expect(blankMakeItLimits(prompt)).toBe(prompt);
    });

    it.each([
        "make it brighter but don't make it harsh",
        "make it punchy, don't make it warm",
        "make it warm, don't make it any brighter",
        "make it punchy, don't make it any warmer",
        'make it warm, never make it harsh',
    ])('reads no limit on a quality other than "louder" in %j', (prompt) => {
        expect(blankMakeItLimits(prompt)).toBe(prompt);
    });

    it.each(['crisper', 'crisp', 'thicker', 'fuller', 'fatter', 'bigger', 'cleaner', 'warm'])(
        'keeps a request for %s that is taken back in the same word',
        (quality) => {
            const prompt = `make it ${quality}, actually don't make it ${quality}`;

            expect(blankMakeItLimits(prompt)).toBe(prompt);
        }
    );

    it.each([
        "make it warm, don't make it louder, or at all",
        "make it warm, don't make it louder, or warm",
        "make it warm, don't make it louder, nor warm",
    ])('reads no limit before a comma that offers "or" or "nor" in %j', (prompt) => {
        expect(blankMakeItLimits(prompt)).toBe(prompt);
    });

    it.each(["make it louder, actually don't make it louder", "make it loud, don't make it any louder"])(
        'reads no limit in %j, which names loudness outside it',
        (prompt) => {
            expect(blankMakeItLimits(prompt)).toBe(prompt);
        }
    );

    it.each(["don't make it louder", "actually, don't make it louder please"])(
        'leaves %j as written, since it asks for nothing but the limit',
        (prompt) => {
            expect(blankMakeItLimits(prompt)).toBe(prompt);
        }
    );
});
