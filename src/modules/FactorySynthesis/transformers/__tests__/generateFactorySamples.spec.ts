import { describe, it, expect } from 'vitest';

import { generateFactorySamples } from '../generateFactorySamples';

describe('generateFactorySamples', () => {
    it('produces at least 60 samples across drums, bass, keys and fx categories', () => {
        const samples = generateFactorySamples();

        expect(samples.length).toBeGreaterThanOrEqual(60);

        const categories = new Set(samples.map((s) => s.category));
        expect(categories.has('drums')).toBe(true);
        expect(categories.has('bass')).toBe(true);
        expect(categories.has('keys')).toBe(true);
        expect(categories.has('fx')).toBe(true);
    });

    it('gives every sample a unique stable id', () => {
        const samples = generateFactorySamples();
        const ids = new Set(samples.map((s) => s.id));
        expect(ids.size).toBe(samples.length);
    });

    it('renders identical samples on every run, because each launch re-renders the pack under the same ids', () => {
        const first = generateFactorySamples();
        const second = generateFactorySamples();

        const differing = first
            .filter((sample, index) => {
                const again = second[index]!;
                return (
                    again.id !== sample.id ||
                    again.channels.length !== sample.channels.length ||
                    again.channels.some((channel, channelIndex) => {
                        const original = sample.channels[channelIndex]!;
                        return channel.length !== original.length || channel.some((value, i) => value !== original[i]);
                    })
                );
            })
            .map((sample) => sample.id);
        expect(second).toHaveLength(first.length);
        expect(differing).toEqual([]);
    });

    it('fills each sample with non-silent audio data', () => {
        const samples = generateFactorySamples();
        for (const sample of samples) {
            const data = sample.channels[0]!;
            let peak = 0;
            for (let i = 0; i < data.length; i++) {
                const a = Math.abs(data[i]!);
                if (a > peak) {
                    peak = a;
                }
            }
            expect(peak).toBeGreaterThan(0);
        }
    });

    it('renders mono packs as one channel and fx packs as two equal-length channels at 44.1 kHz', () => {
        for (const sample of generateFactorySamples()) {
            expect(sample.sampleRate).toBe(44100);
            expect(sample.channels).toHaveLength(sample.category === 'fx' ? 2 : 1);
            for (const channel of sample.channels) {
                expect(channel.length).toBe(sample.channels[0]!.length);
            }
        }
    });

    it('marks factory bass samples at MIDI pitch 24 (C1)', () => {
        const bass = generateFactorySamples().filter((s) => s.category === 'bass');
        expect(bass.length).toBeGreaterThan(0);
        for (const b of bass) {
            expect(b.pitch).toBe(24);
        }
    });

    it('marks factory keys samples at MIDI pitch 48 (C3)', () => {
        const keys = generateFactorySamples().filter((s) => s.category === 'keys');
        expect(keys.length).toBeGreaterThan(0);
        for (const k of keys) {
            expect(k.pitch).toBe(48);
        }
    });

    it('sustains attack-release percussion and impact tails well past their attack', () => {
        const samples = generateFactorySamples();
        const byId = new Map(samples.map((s) => [s.id, s]));

        const expectedMinTailMs: Record<string, number> = {
            'factory-808-tight-hat': 15,
            'factory-808-open-hat': 150,
            'factory-808-rim': 30,
            'factory-909-closed-hat': 35,
            'factory-909-open-hat': 200,
            'factory-909-ride': 400,
            'factory-909-crash': 800,
            'factory-fx-impact-sub-drop': 1500,
        };

        for (const [id, minTailMs] of Object.entries(expectedMinTailMs)) {
            const sample = byId.get(id);
            expect(sample, `missing sample ${id}`).toBeDefined();
            if (!sample) {
                throw new Error(`missing sample ${id}`);
            }
            let lastAbove01 = -1;
            for (const ch of sample.channels) {
                for (let i = 0; i < ch.length; i++) {
                    const v = ch[i];
                    if (v !== undefined && Math.abs(v) > 0.01 && i > lastAbove01) {
                        lastAbove01 = i;
                    }
                }
            }
            const tailMs = lastAbove01 < 0 ? 0 : (lastAbove01 / sample.sampleRate) * 1000;
            expect(tailMs, `${id} tailMs`).toBeGreaterThan(minTailMs);
        }
    });

    it('fades factory-fx-riser-swept-noise out smoothly and keeps all 68 samples finite without clipping', () => {
        const samples = generateFactorySamples();
        expect(samples).toHaveLength(68);

        for (const sample of samples) {
            let peak = 0;
            let hasNonFinite = false;
            for (const ch of sample.channels) {
                for (let i = 0; i < ch.length; i++) {
                    const v = ch[i];
                    if (v === undefined || !Number.isFinite(v)) {
                        hasNonFinite = true;
                        continue;
                    }
                    const abs = Math.abs(v);
                    if (abs > peak) {
                        peak = abs;
                    }
                }
            }
            expect(hasNonFinite, `${sample.id} non-finite sample`).toBe(false);
            expect(peak, `${sample.id} peak`).toBeLessThanOrEqual(1.0);
        }

        const riser = samples.find((s) => s.id === 'factory-fx-riser-swept-noise');
        expect(riser).toBeDefined();
        if (!riser) {
            throw new Error('missing sample factory-fx-riser-swept-noise');
        }
        expect(riser.channels).toHaveLength(2);
        for (const ch of riser.channels) {
            const prevSample = ch.at(-2);
            const lastSample = ch.at(-1);
            expect(prevSample).toBeDefined();
            expect(lastSample).toBeDefined();
            if (prevSample === undefined || lastSample === undefined) {
                throw new Error('riser channel has fewer than 2 samples');
            }
            expect(Math.abs(prevSample)).toBeLessThan(0.005);
            expect(Math.abs(lastSample)).toBeLessThan(0.005);
        }
    });
});
