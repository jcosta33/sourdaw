import { describe, expect, it } from 'vitest';

import { type PerceptualConstraint } from '../../models/PerceptualConstraint';
import { blankHeldLimit } from '../readMakeItLimits';

const CANCELLATION = /(?:do not|don['’]?t|never) make it/iu;

const MIX_LOUDNESS_BOUND: PerceptualConstraint = {
    constraintId: 'loudness-not-raised-v1',
    clause: "don't make it louder",
    scope: { kind: 'mix' },
    protection: { kind: 'measured' },
};

/** The request as grounded when the run recorded a mix loudness bound and protects the given clauses. */
function blankBounded(prompt: string, protectedTexts: readonly string[] = []): string {
    const protectedClauses = protectedTexts.map((text) => ({
        start: prompt.indexOf(text),
        end: prompt.indexOf(text) + text.length,
    }));
    return blankHeldLimit(prompt, { constraints: [MIX_LOUDNESS_BOUND], protectedClauses });
}

describe('blankHeldLimit', () => {
    it.each([
        "make it warm, don't make it louder",
        "make it warm, don't make it any louder",
        "make it warm, don't make it louder please",
        "make it warm, don't make it any louder please",
        "make it warm, don't make it louder, please",
        "make it punchy, don't make it louder",
        'make it warm, don’t make it louder',
        'make it warm, dont make it louder',
        'make it warm, do not make it louder',
        'make it warm, never make it louder',
        "make it warm, don't make it louder.",
    ])('blanks the held limit in %j and keeps the length', (prompt) => {
        const blanked = blankBounded(prompt);

        expect(blanked).not.toMatch(CANCELLATION);
        expect(blanked).toHaveLength(prompt.length);
    });

    it('blanks only the limit before a protection clause, keeping that clause', () => {
        const prompt = "make it warm, don't make it louder, leave the vocals alone";

        const blanked = blankBounded(prompt, ['leave the vocals alone']);

        expect(blanked).toContain('leave the vocals alone');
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
        "make it brighter but don't make it harsh",
        "make it punchy, don't make it warm",
        "make it warm, don't make it any brighter",
        "make it punchy, don't make it any warmer",
        'make it warm, never make it harsh',
    ])('reads no limit in %j', (prompt) => {
        expect(blankBounded(prompt)).toBe(prompt);
    });

    it.each(['crisper', 'crisp', 'thicker', 'fuller', 'fatter', 'bigger', 'cleaner', 'warm'])(
        'keeps a request for %s that is taken back in the same word',
        (quality) => {
            const prompt = `make it ${quality}, actually don't make it ${quality}`;

            expect(blankBounded(prompt)).toBe(prompt);
        }
    );

    it.each([
        "make it warm, don't make it louder, stop",
        "make it warm, don't make it louder, nevermind",
        "make it warm, don't make it louder, cancel",
        "make it warm, don't make it louder, never mind",
        "make it warm, don't make it louder, or at all",
        "make it warm, don't make it louder, or warm",
        "make it warm, don't make it louder, nor warm",
        "make it warm, don't make it louder, warmer or brighter",
        "make it warm, don't make it louder?",
        "make it warm, don't make it louder, please, thanks",
        "don't make it louder, make it warm",
    ])('refuses a limit that words or a question follow in %j', (prompt) => {
        expect(blankBounded(prompt)).toBe(prompt);
    });

    it.each(['make it warm, don t make it louder', "make it warm, don't make it louder, never make it louder"])(
        'reads no single limit in %j',
        (prompt) => {
            expect(blankBounded(prompt)).toBe(prompt);
        }
    );

    it('refuses words after the limit that no protection clause covers', () => {
        const prompt = "make it warm, don't make it louder, leave the vocals alone";

        expect(blankBounded(prompt)).toBe(prompt);
    });

    it.each(["make it louder, actually don't make it louder", "make it loud, don't make it any louder"])(
        'reads no limit in %j, which names loudness before it',
        (prompt) => {
            expect(blankBounded(prompt)).toBe(prompt);
        }
    );

    it.each(["don't make it louder", "actually, don't make it louder please"])(
        'leaves %j as written, since it asks for nothing but the limit',
        (prompt) => {
            expect(blankBounded(prompt)).toBe(prompt);
        }
    );

    const unheld: readonly (readonly [string, readonly PerceptualConstraint[]])[] = [
        ['no constraint', []],
        [
            'only a track-scoped loudness bound',
            [{ ...MIX_LOUDNESS_BOUND, scope: { kind: 'tracks', trackIds: ['track-drums'] } }],
        ],
        ['only another constraint', [{ ...MIX_LOUDNESS_BOUND, constraintId: 'brightness-not-raised-v1' }]],
    ];

    it.each(unheld)('keeps the request as written when the run records %s', (_held, constraints) => {
        const prompt = "make it warm, don't make it louder";

        expect(blankHeldLimit(prompt, { constraints, protectedClauses: [] })).toBe(prompt);
    });
});
