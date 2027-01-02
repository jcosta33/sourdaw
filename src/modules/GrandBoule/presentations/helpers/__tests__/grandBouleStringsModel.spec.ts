import { describe, expect, it } from 'vitest';

import {
    PIANO_HIGHEST_MIDI,
    PIANO_KEY_COUNT,
    PIANO_LOWEST_MIDI,
    STRINGS_BOTTOM,
    STRINGS_SVG_HEIGHT,
    STRINGS_SVG_WIDTH,
    STRINGS_TOP,
    buildStringsGeometry,
    damperLiftFraction,
    formatSignedCents,
    hammerStrikeRatio,
    hitTestVerticalKeyboard,
    isBlackPianoKey,
    keyFundamentalHz,
    keyHasDamper,
    keyRingTimeSeconds,
    keyTuningOffsetCents,
    midiToPianoKey,
    pianoKeyNoteName,
    pianoKeyToMidi,
    railsbackJitterCents,
    railsbackSmoothCents,
    temperamentOffsetCents,
    unisonStringCount,
} from '../grandBouleStringsModel';

describe('grandBouleStringsModel', () => {
    it('maps MIDI notes 21..108 to piano keys 1..88 and rejects notes outside range', () => {
        expect(PIANO_KEY_COUNT).toBe(88);
        expect(midiToPianoKey(PIANO_LOWEST_MIDI)).toBe(1);
        expect(midiToPianoKey(60)).toBe(40);
        expect(midiToPianoKey(69)).toBe(49);
        expect(midiToPianoKey(PIANO_HIGHEST_MIDI)).toBe(88);
        expect(midiToPianoKey(20)).toBeNull();
        expect(midiToPianoKey(109)).toBeNull();
        expect(midiToPianoKey(60.5)).toBeNull();

        expect(pianoKeyToMidi(1)).toBe(21);
        expect(pianoKeyToMidi(40)).toBe(60);
        expect(pianoKeyToMidi(88)).toBe(108);
        expect(pianoKeyNoteName(1)).toBe('A0');
        expect(pianoKeyNoteName(40)).toBe('C4');
        expect(pianoKeyNoteName(41)).toBe('C\u266F4');
        expect(pianoKeyNoteName(88)).toBe('C8');
        expect(isBlackPianoKey(1)).toBe(false);
        expect(isBlackPianoKey(2)).toBe(true);
        expect(isBlackPianoKey(40)).toBe(false);
        expect(isBlackPianoKey(41)).toBe(true);
    });

    it('matches Rust DSP unison string counts, damper ranges, and strike ratios', () => {
        expect(unisonStringCount(1)).toBe(1);
        expect(unisonStringCount(8)).toBe(1);
        expect(unisonStringCount(9)).toBe(2);
        expect(unisonStringCount(16)).toBe(2);
        expect(unisonStringCount(17)).toBe(3);
        expect(unisonStringCount(40)).toBe(3);
        expect(unisonStringCount(88)).toBe(3);

        expect(keyHasDamper(1)).toBe(true);
        expect(keyHasDamper(76)).toBe(true);
        expect(keyHasDamper(77)).toBe(false);
        expect(keyHasDamper(88)).toBe(false);

        expect(hammerStrikeRatio(1)).toBeCloseTo(1 / 7, 6);
        expect(hammerStrikeRatio(40)).toBeCloseTo(1 / 8, 6);
        expect(hammerStrikeRatio(88)).toBeCloseTo(1 / 12, 6);
    });

    it('matches all six Rust historical temperament tables', () => {
        expect(temperamentOffsetCents(0, 40)).toBe(0);
        expect(temperamentOffsetCents(0, 49)).toBe(0);
        expect(temperamentOffsetCents(1, 40)).toBe(11.7);
        expect(temperamentOffsetCents(1, 49)).toBe(0.0);
        expect(temperamentOffsetCents(2, 40)).toBe(10.3);
        expect(temperamentOffsetCents(2, 44)).toBe(-3.4);
        expect(temperamentOffsetCents(3, 40)).toBe(5.9);
        expect(temperamentOffsetCents(3, 51)).toBe(-3.9);
        expect(temperamentOffsetCents(4, 41)).toBe(-3.9);
        expect(temperamentOffsetCents(4, 46)).toBe(-5.9);
        expect(temperamentOffsetCents(5, 43)).toBe(20.5);
        expect(temperamentOffsetCents(5, 48)).toBe(-17.1);
    });

    it('anchors Railsback smooth and jitter curves at A4 = 0 and matches Classic Miche Vallotti C4', () => {
        expect(railsbackSmoothCents(49)).toBe(0);
        expect(railsbackSmoothCents(1)).toBeCloseTo(-17, 5);
        expect(railsbackSmoothCents(88)).toBeCloseTo(39, 5);
        expect(railsbackJitterCents(49)).toBe(0);

        const tuning = { key: 40, stretchAmount: 1, temperament: 3 as const };
        const cents = keyTuningOffsetCents(tuning);
        const hz = keyFundamentalHz(tuning);
        const held = keyRingTimeSeconds({
            ...tuning,
            isHeld: true,
            sustain: 0.76,
            sustainThreshold: 0.15,
        });
        const released = keyRingTimeSeconds({
            ...tuning,
            isHeld: false,
            sustain: 0.76,
            sustainThreshold: 0.15,
        });

        expect(hz.toFixed(1)).toBe('262.2');
        expect(formatSignedCents(cents)).toBe('+3.9');
        expect(formatSignedCents(-2.14)).toBe('\u22122.1');
        expect(formatSignedCents(0)).toBe('0.0');
        expect(held.toFixed(1)).toBe('10.8');
        expect(released.toFixed(1)).toBe('3.0');

        const firmerDamper = keyRingTimeSeconds({
            ...tuning,
            isHeld: false,
            sustain: 0.76,
            sustainThreshold: 0.15,
            damperFirmness: 1.5,
        });
        expect(firmerDamper.toFixed(1)).toBe('2.2');

        const a0Held = keyRingTimeSeconds({
            key: 1,
            isHeld: true,
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
        });
        const c8Held = keyRingTimeSeconds({
            key: 88,
            isHeld: true,
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
        });
        expect(a0Held).toBeGreaterThan(16);
        expect(a0Held).toBeLessThan(18.5);
        expect(c8Held).toBeGreaterThan(0.7);
        expect(c8Held).toBeLessThan(1.4);
    });

    it('computes smoothstep damper lift fraction clamped to [0, 0.5]..0.85', () => {
        expect(damperLiftFraction(0, 0.15)).toBe(0);
        expect(damperLiftFraction(0.15, 0.15)).toBe(0);
        expect(damperLiftFraction(0.5, 0.15)).toBe(0.5);
        expect(damperLiftFraction(0.85, 0.15)).toBe(1);
        expect(damperLiftFraction(1, 0.15)).toBe(1);
        expect(damperLiftFraction(0.4, 0.9)).toBe(0);
    });

    it('emits 1x single-line rects vs 2x unison course rects and respects idle vs ready state', () => {
        const countRects = (path: string): number => (path.match(/M/gu) ?? []).length;

        const single = buildStringsGeometry({
            activeNotes: new Map(),
            engineReady: true,
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
            singleLinePerKey: true,
        });
        expect(countRects(single.restPath)).toBe(88);
        expect(countRects(single.ringPath)).toBe(88);
        expect(single.playPath).toBe('');
        expect(countRects(single.feltPath)).toBe(76);

        const unison = buildStringsGeometry({
            activeNotes: new Map(),
            engineReady: true,
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
            singleLinePerKey: false,
        });
        // 8 monochord + 8 bichord + 72 trichord = 240 courses
        expect(countRects(unison.restPath)).toBe(240);
        expect(countRects(unison.ringPath)).toBe(240);

        const held = buildStringsGeometry({
            activeNotes: new Map([[60, 0.8]]),
            engineReady: true,
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
            singleLinePerKey: false,
        });
        expect(countRects(held.playPath)).toBe(1);
        expect(held.whiteKeys.playPath).not.toBe('');
        expect(countRects(held.feltPath)).toBe(75);

        const idle = buildStringsGeometry({
            activeNotes: new Map([[60, 0.8]]),
            engineReady: false,
            stretchAmount: 1,
            temperament: 3,
            sustain: 0.76,
            sustainThreshold: 0.15,
            singleLinePerKey: false,
        });
        expect(idle.playPath).toBe('');
        expect(idle.ringPath).toBe('');
        expect(idle.whiteKeys.playPath).toBe('');
        expect(idle.blackKeys.playPath).toBe('');
        expect(countRects(idle.restPath)).toBe(240);
        expect(countRects(idle.feltPath)).toBe(76);
    });

    it('hit-tests black keys ahead of white keys and returns null outside the keyboard strip', () => {
        expect(STRINGS_SVG_WIDTH).toBe(640);
        expect(STRINGS_SVG_HEIGHT).toBe(584);
        // Key 2 = A#0 (MIDI 22): y in [42, 48]
        expect(hitTestVerticalKeyboard(60, 45)).toBe(22);
        // Same y=43 to the left of the black-key strip (x=35) hits white key A0 (MIDI 21)
        expect(hitTestVerticalKeyboard(35, 43)).toBe(21);
        // y=46 to the left of black-key strip hits white key B0 (MIDI 23)
        expect(hitTestVerticalKeyboard(35, 46)).toBe(23);
        // C4 (key 40, MIDI 60): y in [270, 276]
        expect(hitTestVerticalKeyboard(35, 273)).toBe(60);

        expect(hitTestVerticalKeyboard(29, 273)).toBeNull();
        expect(hitTestVerticalKeyboard(77, 273)).toBeNull();
        expect(hitTestVerticalKeyboard(50, STRINGS_TOP - 1)).toBeNull();
        expect(hitTestVerticalKeyboard(50, STRINGS_BOTTOM + 1)).toBeNull();
    });
});
