import { describe, expect, it } from 'vitest';

import { asBaseAudioContext, createMockAudioContext } from '../../../../../../helpers/__tests__/audioContext.mock';
import { type OfflineDeviceNode } from '../../types';
import { applyDistortionParams } from '../applyDistortionParams';
import { createDistortion } from '../createDistortion';

function connections(node: AudioNode): readonly unknown[] {
    const value: unknown = Reflect.get(node, 'connectedTo');
    if (!Array.isArray(value)) {
        throw new TypeError('Expected a mock audio node that records its connections');
    }
    return value;
}

function namedNode(device: OfflineDeviceNode, name: string): AudioNode {
    const node = device.namedNodes?.[name];
    if (!node) {
        throw new Error(`createDistortion exposes no named node ${name}`);
    }
    return node;
}

function shaper(node: AudioNode): WaveShaperNode {
    const candidate = node as Partial<WaveShaperNode>;
    if (typeof candidate.oversample !== 'string' || !(candidate.curve instanceof Float32Array)) {
        throw new TypeError('Expected a WaveShaperNode');
    }
    return candidate as WaveShaperNode;
}

function gainValue(node: AudioNode): number {
    const candidate = node as Partial<GainNode>;
    if (!candidate.gain) {
        throw new Error('Expected a GainNode');
    }
    return candidate.gain.value;
}

function curveValue(curve: Float32Array, input: number): number {
    const position = ((Math.max(-1, Math.min(1, input)) + 1) / 2) * (curve.length - 1);
    const lower = Math.floor(position);
    const upper = Math.min(curve.length - 1, lower + 1);
    const fraction = position - lower;
    return curve[lower]! + fraction * (curve[upper]! - curve[lower]!);
}

describe('createDistortion oversampled dry/wet alignment', () => {
    it('sends the dry branch through a wave shaper oversampled like the wet branch', () => {
        const device = createDistortion(asBaseAudioContext(createMockAudioContext()));
        const wetShaper = shaper(namedNode(device, 'shaper'));
        const dryShaper = shaper(namedNode(device, 'dryShaper'));

        expect(wetShaper.oversample).toBe('4x');
        expect(dryShaper.oversample).toBe(wetShaper.oversample);

        const dry = namedNode(device, 'dry');
        const dryTrim = namedNode(device, 'dryTrim');
        const dryRestore = namedNode(device, 'dryRestore');
        expect(connections(dry)).toContain(dryTrim);
        expect(connections(dryTrim)).toContain(dryShaper);
        expect(connections(dryShaper)).toContain(dryRestore);
        expect(connections(dryRestore)).toContain(device.outputNode);
    });

    it('gives the dry shaper and identity curve, so it carries latency without shaping', () => {
        const device = createDistortion(asBaseAudioContext(createMockAudioContext()));
        const dryShaper = shaper(namedNode(device, 'dryShaper'));
        const curve = dryShaper.curve!;

        for (const input of [-1, -0.75, -0.25, 0, 0.25, 0.75, 1]) {
            expect(curveValue(curve, input)).toBeCloseTo(input, 6);
        }
    });

    it('restores the dry gain after the headroom trim around the shaper', () => {
        const device = createDistortion(asBaseAudioContext(createMockAudioContext()));
        applyDistortionParams(device, { 'dist-mix': 0.4 });
        const dryTrim = namedNode(device, 'dryTrim');
        const dryRestore = namedNode(device, 'dryRestore');

        const trim = gainValue(dryTrim);
        const restore = gainValue(dryRestore);
        expect(trim).toBeGreaterThan(0);
        expect(1 / trim).toBeGreaterThanOrEqual(2);
        expect(trim * restore).toBe(1);
        expect(gainValue(namedNode(device, 'dry'))).toBeCloseTo(0.6, 12);
    });
});
