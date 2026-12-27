import { describe, expect, it, type Mock } from 'vitest';

import { asBaseAudioContext, createMockAudioContext } from '../../../../../../helpers/__tests__/audioContext.mock';
import { type OfflineDeviceNode } from '../../types';
import { applyAutoPanParams } from '../applyAutoPanParams';
import { applyFlangerParams } from '../applyFlangerParams';
import { applyPhaserParams } from '../applyPhaserParams';
import { applyStereoWidenerParams } from '../applyStereoWidenerParams';
import { applyTremoloParams } from '../applyTremoloParams';
import { createAutoPan } from '../createAutoPan';
import { createFlanger } from '../createFlanger';
import { createPhaser } from '../createPhaser';
import { createStereoWidener } from '../createStereoWidener';
import { createTremolo } from '../createTremolo';

function param(node: unknown, property: string): { value: number } {
    const candidate: unknown = node ? Reflect.get(node, property) : null;
    if (typeof candidate !== 'object' || candidate === null || !('value' in candidate)) {
        throw new Error(`Expected AudioParam at .${property}`);
    }
    return candidate as { value: number };
}

// Build an OfflineDeviceNode that resolves every node through the `dn.nodes[]` fallback
// path (namedNodes omitted), so the `nn?.x ?? dn.nodes[i]` nullish branches are exercised.
function deviceFromNodesOnly(nodes: AudioNode[]): OfflineDeviceNode {
    return {
        inputNode: nodes[0]!,
        outputNode: nodes[nodes.length - 1]!,
        nodes,
    };
}

describe('applyPhaserParams', () => {
    it('applies rate, depth and feedback via namedNodes', () => {
        const ctx = createMockAudioContext();
        const device = createPhaser(asBaseAudioContext(ctx));

        applyPhaserParams(device, {
            'phaser-rate': 2.5,
            'phaser-depth': 0.4,
            'phaser-feedback': 0.7,
        });

        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(2.5);
        // depth: lfoGain = depth*1000, wet = min(1, depth*0.5+0.25), dry = 1 - wet
        expect(param(device.namedNodes!.lfoGain, 'gain').value).toBe(0.4 * 1000);
        const expectedWet = Math.min(1, 0.4 * 0.5 + 0.25);
        expect(param(device.namedNodes!.wet, 'gain').value).toBe(expectedWet);
        expect(param(device.namedNodes!.dry, 'gain').value).toBe(1 - expectedWet);
        expect(param(device.namedNodes!.feedback, 'gain').value).toBe(0.7);
        device.dispose?.();
    });

    it('rewires the allpass chain to the requested stage count instead of writing Q', () => {
        const ctx = createMockAudioContext();
        const device = createPhaser(asBaseAudioContext(ctx));
        const nn = device.namedNodes!;
        const filter6 = nn.filter6 as unknown as { connectedTo: unknown[]; Q: { value: number } };
        const filter7 = nn.filter7 as unknown as { connectedTo: unknown[] };

        applyPhaserParams(device, { 'phaser-stages': 7 });

        // The seventh stage (filter6) is now the chain's tail feeding the wet
        // gain, the eighth is out of the chain, and no filter Q moved.
        expect(filter6.connectedTo).toContain(nn.wet);
        expect(filter7.connectedTo).not.toContain(nn.wet);
        expect(filter6.Q.value).toBe(0.5);
        device.dispose?.();
    });

    it('resolves nodes through the nodes[] fallback when namedNodes is absent', () => {
        const ctx = createMockAudioContext();
        const base = createPhaser(asBaseAudioContext(ctx));
        // nodes layout: [splitter(0), dry(1), wet(2), filter0..filter11(3..14),
        // lfo(15), lfoGain(16), feedback(17), merger(18)]
        const fallback = deviceFromNodesOnly(base.nodes);

        applyPhaserParams(fallback, {
            'phaser-rate': 3,
            'phaser-depth': 0.6,
            'phaser-feedback': 0.2,
            'phaser-stages': 9,
        });

        expect(param(fallback.nodes[15], 'frequency').value).toBe(3);
        expect(param(fallback.nodes[16], 'gain').value).toBe(0.6 * 1000);
        const expectedWet = Math.min(1, 0.6 * 0.5 + 0.25);
        // wet is index 2 in fallback resolution (dn.nodes[2])
        expect(param(fallback.nodes[2], 'gain').value).toBe(expectedWet);
        expect(param(fallback.nodes[1], 'gain').value).toBe(1 - expectedWet);
        expect(param(fallback.nodes[17], 'gain').value).toBe(0.2);
        // The stage rewire ran through the fallback resolution too: the 9th
        // stage (filter8 = nodes[11]) is the chain tail feeding the wet gain.
        expect((fallback.nodes[11] as unknown as { connectedTo: unknown[] }).connectedTo).toContain(fallback.nodes[2]);
    });

    it('leaves values untouched when params object is empty', () => {
        const ctx = createMockAudioContext();
        const device = createPhaser(asBaseAudioContext(ctx));
        const beforeLfo = param(device.namedNodes!.lfo, 'frequency').value;
        applyPhaserParams(device, {});
        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(beforeLfo);
        device.dispose?.();
    });

    it('stops the LFO once and exposes every unique graph node for host teardown', () => {
        const ctx = createMockAudioContext();
        const device = createPhaser(asBaseAudioContext(ctx));
        const lfo = device.namedNodes!.lfo as OscillatorNode;

        device.dispose?.();
        device.dispose?.();

        expect(device.dispose).toBeTypeOf('function');
        expect(new Set(device.nodes).size).toBe(device.nodes.length);
        expect(device.nodes).toContain(device.namedNodes!.merger);
        expect(lfo.stop).toHaveBeenCalledTimes(1);
    });
});

describe('applyFlangerParams', () => {
    it('applies rate, depth, feedback and mix via namedNodes', () => {
        const ctx = createMockAudioContext();
        const device = createFlanger(asBaseAudioContext(ctx));

        applyFlangerParams(device, {
            'flanger-rate': 1.2,
            'flanger-depth': 15,
            'flanger-feedback': 0.4,
            'flanger-mix': 0.35,
        });

        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(1.2);
        expect(param(device.namedNodes!.lfoGain, 'gain').value).toBe(15 / 1000);
        expect(param(device.namedNodes!.delay, 'delayTime').value).toBe(Math.max(0.001, 15 / 1000));
        expect(param(device.namedNodes!.feedback, 'gain').value).toBe(0.4);
        expect(param(device.namedNodes!.wet, 'gain').value).toBe(0.35);
        expect(param(device.namedNodes!.dry, 'gain').value).toBe(1 - 0.35);
        device.dispose?.();
    });

    it('clamps delay time to a 1ms floor on very small depth', () => {
        const ctx = createMockAudioContext();
        const device = createFlanger(asBaseAudioContext(ctx));
        applyFlangerParams(device, { 'flanger-depth': 0.0001 });
        expect(param(device.namedNodes!.delay, 'delayTime').value).toBe(0.001);
        device.dispose?.();
    });

    it('resolves nodes through the nodes[] fallback when namedNodes is absent', () => {
        const ctx = createMockAudioContext();
        const base = createFlanger(asBaseAudioContext(ctx));
        // nodes: [splitter(0), dry(1), wet(2), delay(3), lfo(4), lfoGain(5), feedback(6), merger(7)]
        const fallback = deviceFromNodesOnly(base.nodes);
        applyFlangerParams(fallback, {
            'flanger-rate': 0.8,
            'flanger-depth': 10,
            'flanger-feedback': 0.3,
            'flanger-mix': 0.5,
        });
        expect(param(fallback.nodes[4], 'frequency').value).toBe(0.8);
        expect(param(fallback.nodes[5], 'gain').value).toBe(10 / 1000);
        expect(param(fallback.nodes[3], 'delayTime').value).toBe(Math.max(0.001, 10 / 1000));
        expect(param(fallback.nodes[6], 'gain').value).toBe(0.3);
        expect(param(fallback.nodes[2], 'gain').value).toBe(0.5);
        expect(param(fallback.nodes[1], 'gain').value).toBe(0.5);
    });

    it('leaves values untouched when params object is empty', () => {
        const ctx = createMockAudioContext();
        const device = createFlanger(asBaseAudioContext(ctx));
        const before = param(device.namedNodes!.lfo, 'frequency').value;
        applyFlangerParams(device, {});
        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(before);
        device.dispose?.();
    });
});

describe('applyAutoPanParams', () => {
    it('applies rate, depth and triangle shape via namedNodes', () => {
        const ctx = createMockAudioContext();
        const device = createAutoPan(asBaseAudioContext(ctx));
        applyAutoPanParams(device, { 'autopan-rate': 4, 'autopan-depth': 0.9, 'autopan-shape': 1 });
        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(4);
        expect(param(device.namedNodes!.lfoGainL, 'gain').value).toBe(0.9 * 0.5);
        expect(param(device.namedNodes!.lfoGainR, 'gain').value).toBe(-(0.9 * 0.5));
        expect((device.namedNodes!.lfo as OscillatorNode).type).toBe('triangle');
        device.dispose?.();
    });

    it('selects sine shape when shape is not 1', () => {
        const ctx = createMockAudioContext();
        const device = createAutoPan(asBaseAudioContext(ctx));
        applyAutoPanParams(device, { 'autopan-shape': 0 });
        expect((device.namedNodes!.lfo as OscillatorNode).type).toBe('sine');
        device.dispose?.();
    });

    it('resolves nodes through the nodes[] fallback when namedNodes is absent', () => {
        const ctx = createMockAudioContext();
        const base = createAutoPan(asBaseAudioContext(ctx));
        // nodes: [input(0), splitter(1), merger(2), leftGain(3), rightGain(4), lfo(5), lfoGainL(6), lfoGainR(7), output(8)]
        const fallback = deviceFromNodesOnly(base.nodes);
        applyAutoPanParams(fallback, { 'autopan-rate': 2, 'autopan-depth': 0.4, 'autopan-shape': 1 });
        expect(param(fallback.nodes[5], 'frequency').value).toBe(2);
        expect(param(fallback.nodes[6], 'gain').value).toBe(0.4 * 0.5);
        expect(param(fallback.nodes[7], 'gain').value).toBe(-(0.4 * 0.5));
        expect((fallback.nodes[5] as OscillatorNode).type).toBe('triangle');
    });

    it('leaves values untouched when params object is empty', () => {
        const ctx = createMockAudioContext();
        const device = createAutoPan(asBaseAudioContext(ctx));
        const before = param(device.namedNodes!.lfo, 'frequency').value;
        applyAutoPanParams(device, {});
        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(before);
        device.dispose?.();
    });
});

describe('applyStereoWidenerParams', () => {
    it('applies width, mid (dB→gain), side (dB→gain) and mono-bass via namedNodes', () => {
        const ctx = createMockAudioContext();
        const device = createStereoWidener(asBaseAudioContext(ctx));
        applyStereoWidenerParams(device, {
            'width-amount': 1.5,
            'width-mid': -6,
            'width-side': -12,
            'width-mono-bass': 120,
        });
        expect(param(device.namedNodes!.sideGain, 'gain').value).toBe(1.5);
        expect(param(device.namedNodes!.midGain, 'gain').value).toBeCloseTo(10 ** (-6 / 20));
        expect(param(device.namedNodes!.sideLevel, 'gain').value).toBeCloseTo(10 ** (-12 / 20));
        expect(param(device.namedNodes!.monoBassFilter, 'frequency').value).toBe(120);
        expect(param(device.namedNodes!.monoBassFilterSecondStage, 'frequency').value).toBe(120);
        expect(param(device.namedNodes!.monoBassLegacyFilter, 'frequency').value).toBe(120);
    });

    it('resolves nodes through the nodes[] fallback when namedNodes is absent', () => {
        const ctx = createMockAudioContext();
        const base = createStereoWidener(asBaseAudioContext(ctx));
        // nodes: [input(0), output(1), splitter(2), merger(3), midSum(4), sideSum(5),
        // rightInvert(6), midGain(7), sideGain(8), monoBassFilter(9), sideInvert(10), sideLevel(11),
        // monoBassFilterSecondStage(12), monoBassLegacyFilter(13), monoBassSteepGain(14), monoBassLegacyGain(15)]
        const fallback = deviceFromNodesOnly(base.nodes);
        applyStereoWidenerParams(fallback, {
            'width-amount': 0.8,
            'width-mid': 0,
            'width-side': 6,
            'width-mono-bass': 80,
        });
        expect(param(fallback.nodes[8], 'gain').value).toBe(0.8);
        expect(param(fallback.nodes[7], 'gain').value).toBe(10 ** (0 / 20));
        expect(param(fallback.nodes[11], 'gain').value).toBeCloseTo(10 ** (6 / 20));
        expect(param(fallback.nodes[9], 'frequency').value).toBe(80);
        expect(param(fallback.nodes[12], 'frequency').value).toBe(80);
        expect(param(fallback.nodes[13], 'frequency').value).toBe(80);
    });

    it('leaves values untouched when params object is empty', () => {
        const ctx = createMockAudioContext();
        const device = createStereoWidener(asBaseAudioContext(ctx));
        const before = param(device.namedNodes!.sideGain, 'gain').value;
        applyStereoWidenerParams(device, {});
        expect(param(device.namedNodes!.sideGain, 'gain').value).toBe(before);
    });

    describe('Steep Mono Bass switch (ADR 0067, crossfaded per ADR 0069)', () => {
        type GainParamLike = {
            value: number;
            cancelScheduledValues: Mock;
            setValueAtTime: Mock;
            linearRampToValueAtTime: Mock;
        };
        type FilterLike = { type: string; Q: { value: number } };
        const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);

        function switchGains(device: OfflineDeviceNode): { steep: GainParamLike; legacy: GainParamLike } {
            return {
                steep: param(device.nodes[14], 'gain') as GainParamLike,
                legacy: param(device.nodes[15], 'gain') as GainParamLike,
            };
        }

        /** Every filter's type and Q, with Q rounded so a decibel figure compares exactly. */
        function filterState(device: OfflineDeviceNode) {
            return [9, 12, 13].map((index) => {
                const filter = device.nodes[index] as unknown as FilterLike;
                return { type: filter.type, qDb: Number(filter.Q.value.toFixed(6)) };
            });
        }

        const FILTERS = [
            { type: 'highpass', qDb: Number(BUTTERWORTH_Q_DB.toFixed(6)) },
            { type: 'highpass', qDb: Number(BUTTERWORTH_Q_DB.toFixed(6)) },
            { type: 'highpass', qDb: 1 },
        ];

        function createWidenerWithMockContext() {
            const ctx = createMockAudioContext();
            const device = createStereoWidener(asBaseAudioContext(ctx));
            // Mock nodes default to a bare shim context without baseLatency/outputLatency;
            // bind the switch gains to `ctx` so reads observe the live mock context properties.
            Reflect.set(device.nodes[14] ?? {}, 'context', ctx);
            Reflect.set(device.nodes[15] ?? {}, 'context', ctx);
            return { ctx, device };
        }

        function setCurrentTime(node: AudioNode | undefined, seconds: number): void {
            Reflect.set(Reflect.get(node ?? {}, 'context'), 'currentTime', seconds);
        }

        function setContextProperty(node: AudioNode | undefined, property: string, value: unknown): void {
            Reflect.set(Reflect.get(node ?? {}, 'context'), property, value);
        }

        it('builds the steep path selected, and a first write selects its path at once without a ramp', () => {
            const { device } = createWidenerWithMockContext();
            const { steep, legacy } = switchGains(device);
            expect([steep.value, legacy.value]).toEqual([1, 0]);

            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });

            expect([steep.value, legacy.value]).toEqual([0, 1]);
            expect(steep.linearRampToValueAtTime).not.toHaveBeenCalled();
            expect(legacy.linearRampToValueAtTime).not.toHaveBeenCalled();
        });

        /** One render quantum at the mock context's 48 kHz: minimum lead before a fade starts. */
        const QUANTUM_SECONDS = 128 / 48_000;

        /** The fade a toggle scheduled on a gain: the [level, time] of its last two ramp points. */
        function lastFade(gain: GainParamLike): number[][] {
            return gain.linearRampToValueAtTime.mock.calls.slice(-2).map(([level, time]) => [level, time]);
        }

        function expectFade(gain: GainParamLike, expected: number[][]): void {
            const fade = lastFade(gain);
            expect(fade).toHaveLength(2);
            for (const [index, value] of fade.flat().entries()) {
                expect(value).toBeCloseTo(expected.flat()[index]!, 9);
            }
        }

        it('crossfades a later toggle over 10 ms, baseLatency ahead without outputLatency, both ways, and never touches a filter', () => {
            const { device } = createWidenerWithMockContext();
            const { steep, legacy } = switchGains(device);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 1 });
            setCurrentTime(device.nodes[14], 2);

            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });

            // Default mock baseLatency is 0.01 (> 128/48000); outputLatency (0.02) is excluded.
            const start = 2 + 0.01;
            expect(steep.cancelScheduledValues).toHaveBeenLastCalledWith(start);
            expect(legacy.cancelScheduledValues).toHaveBeenLastCalledWith(start);
            expectFade(steep, [
                [1, start],
                [0, start + 0.01],
            ]);
            expectFade(legacy, [
                [0, start],
                [1, start + 0.01],
            ]);
            expect(filterState(device)).toEqual(FILTERS);

            setContextProperty(device.nodes[14], 'baseLatency', 0.04);
            setContextProperty(device.nodes[14], 'outputLatency', 0.08);
            setCurrentTime(device.nodes[14], 3);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 1 });

            const back = 3 + 0.04;
            expect(steep.cancelScheduledValues).toHaveBeenLastCalledWith(back);
            expect(legacy.cancelScheduledValues).toHaveBeenLastCalledWith(back);
            expectFade(steep, [
                [0, back],
                [1, back + 0.01],
            ]);
            expectFade(legacy, [
                [1, back],
                [0, back + 0.01],
            ]);
            expect(filterState(device)).toEqual(FILTERS);
        });

        it.each([
            ['undefined (OfflineAudioContext)', undefined],
            ['0', 0],
            ['smaller than one quantum (0.001)', 0.001],
            ['negative (-0.05)', -0.05],
            ['NaN', Number.NaN],
            ['Infinity', Number.POSITIVE_INFINITY],
        ])('falls back to one render quantum ahead when baseLatency is %s', (_label, baseLatency) => {
            const { device } = createWidenerWithMockContext();
            const { steep, legacy } = switchGains(device);
            setContextProperty(device.nodes[14], 'baseLatency', baseLatency);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 1 });
            setCurrentTime(device.nodes[14], 2);

            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });

            const start = 2 + QUANTUM_SECONDS;
            expect(steep.cancelScheduledValues).toHaveBeenLastCalledWith(start);
            expect(legacy.cancelScheduledValues).toHaveBeenLastCalledWith(start);
            expectFade(steep, [
                [1, start],
                [0, start + 0.01],
            ]);
            expectFade(legacy, [
                [0, start],
                [1, start + 0.01],
            ]);
        });

        it('turns a toggle during a running fade around from the level the fade has reached at currentTime + baseLatency', () => {
            const { device } = createWidenerWithMockContext();
            const { steep, legacy } = switchGains(device);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 1 });
            setCurrentTime(device.nodes[14], 2);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });

            // First fade runs [2.01, 2.02]. With baseLatency = 0.01, toggling at 2.005 starts at 2.015 (midpoint 0.5).
            setCurrentTime(device.nodes[14], 2.005);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 1 });

            const start = 2.005 + 0.01;
            expect(steep.cancelScheduledValues).toHaveBeenLastCalledWith(start);
            expectFade(steep, [
                [0.5, start],
                [1, start + 0.01],
            ]);
            expectFade(legacy, [
                [0.5, start],
                [0, start + 0.01],
            ]);
            expect(steep.setValueAtTime).not.toHaveBeenCalled();
        });

        it('clamps a toggle fade start to the previous fadeStart when baseLatency shrinks across rapid toggles', () => {
            const { device } = createWidenerWithMockContext();
            const { steep, legacy } = switchGains(device);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 1 });

            setCurrentTime(device.nodes[14], 2);
            setContextProperty(device.nodes[14], 'baseLatency', 0.01);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });

            setCurrentTime(device.nodes[14], 2.002);
            setContextProperty(device.nodes[14], 'baseLatency', 0.04);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 1 });

            // baseLatency shrinks so 2.005 + 0.01 (2.015) would step before Toggle 2's fadeStart (2.042).
            setCurrentTime(device.nodes[14], 2.005);
            setContextProperty(device.nodes[14], 'baseLatency', 0.01);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });

            const clampedStart = 2.042;
            expect(steep.cancelScheduledValues).toHaveBeenLastCalledWith(clampedStart);
            expect(legacy.cancelScheduledValues).toHaveBeenLastCalledWith(clampedStart);
            expectFade(steep, [
                [0, clampedStart],
                [0, clampedStart + 0.01],
            ]);
            expectFade(legacy, [
                [1, clampedStart],
                [1, clampedStart + 0.01],
            ]);
        });

        it('schedules nothing when a write repeats the position the switch already holds', () => {
            const { device } = createWidenerWithMockContext();
            const { steep, legacy } = switchGains(device);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });

            expect(steep.linearRampToValueAtTime).not.toHaveBeenCalled();
            expect(legacy.linearRampToValueAtTime).not.toHaveBeenCalled();
            expect([steep.value, legacy.value]).toEqual([0, 1]);
        });

        it('switches through the nodes[] fallback when namedNodes is absent', () => {
            const { device: base } = createWidenerWithMockContext();
            const fallback = deviceFromNodesOnly(base.nodes);
            const { steep, legacy } = switchGains(fallback);

            applyStereoWidenerParams(fallback, { 'width-mono-bass-steep': 0 });
            expect([steep.value, legacy.value]).toEqual([0, 1]);

            applyStereoWidenerParams(fallback, { 'width-mono-bass-steep': 1 });
            expectFade(steep, [
                [0, 0.01],
                [1, 0.02],
            ]);
            expectFade(legacy, [
                [1, 0.01],
                [0, 0.02],
            ]);
        });

        it('keeps every filter on the same crossover frequency whichever way the switch is set', () => {
            const device = createStereoWidener(asBaseAudioContext(createMockAudioContext()));
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0, 'width-mono-bass': 90 });
            expect(param(device.namedNodes!.monoBassFilter, 'frequency').value).toBe(90);
            expect(param(device.namedNodes!.monoBassFilterSecondStage, 'frequency').value).toBe(90);
            expect(param(device.namedNodes!.monoBassLegacyFilter, 'frequency').value).toBe(90);
        });

        it('leaves the selection as it is when a write does not carry the switch', () => {
            const device = createStereoWidener(asBaseAudioContext(createMockAudioContext()));
            const { steep, legacy } = switchGains(device);
            applyStereoWidenerParams(device, { 'width-mono-bass-steep': 0 });
            applyStereoWidenerParams(device, { 'width-amount': 1.2, 'width-mono-bass': 140 });
            expect([steep.value, legacy.value]).toEqual([0, 1]);
            expect(steep.linearRampToValueAtTime).not.toHaveBeenCalled();
        });
    });
});

describe('applyTremoloParams', () => {
    it('applies rate, depth and square shape via namedNodes', () => {
        const ctx = createMockAudioContext();
        const device = createTremolo(asBaseAudioContext(ctx));
        applyTremoloParams(device, { 'trem-rate': 7, 'trem-depth': 0.6, 'trem-shape': 1 });
        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(7);
        expect(param(device.namedNodes!.lfoDepth, 'gain').value).toBe(0.6);
        expect((device.namedNodes!.lfo as OscillatorNode).type).toBe('square');
        device.dispose?.();
    });

    it('selects sine shape when shape is not 1', () => {
        const ctx = createMockAudioContext();
        const device = createTremolo(asBaseAudioContext(ctx));
        applyTremoloParams(device, { 'trem-shape': 2 });
        expect((device.namedNodes!.lfo as OscillatorNode).type).toBe('sine');
        device.dispose?.();
    });

    it('resolves nodes through the nodes[] fallback when namedNodes is absent', () => {
        const ctx = createMockAudioContext();
        const base = createTremolo(asBaseAudioContext(ctx));
        // nodes: [input(0), tremGain(1), lfo(2), lfoDepth(3)]
        const fallback = deviceFromNodesOnly(base.nodes);
        applyTremoloParams(fallback, { 'trem-rate': 3, 'trem-depth': 0.2, 'trem-shape': 1 });
        expect(param(fallback.nodes[2], 'frequency').value).toBe(3);
        expect(param(fallback.nodes[3], 'gain').value).toBe(0.2);
        expect((fallback.nodes[2] as OscillatorNode).type).toBe('square');
    });

    it('leaves values untouched when params object is empty', () => {
        const ctx = createMockAudioContext();
        const device = createTremolo(asBaseAudioContext(ctx));
        const before = param(device.namedNodes!.lfo, 'frequency').value;
        applyTremoloParams(device, {});
        expect(param(device.namedNodes!.lfo, 'frequency').value).toBe(before);
        device.dispose?.();
    });
});
