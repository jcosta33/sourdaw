import { describe, expect, it } from 'vitest';

import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { assignGrooveTemplate, createGrooveTemplate } from '#/modules/MIDI/useCases';

import { createDefaultKit, type Step, type ToasterKit } from '../../models/ToasterKit';
import { getToasterStepLights } from '../getToasterStepLights';

const DEVICE_ID = 'toaster-step-lights';

type StepEdit = { padIndex: number; stepIndex: number; step: Partial<Step> };

function kitWith(edits: StepEdit[], pads: Record<number, { muted?: boolean; soloed?: boolean }> = {}): ToasterKit {
    const kit = createDefaultKit();
    return {
        ...kit,
        pads: kit.pads.map((pad, index) => ({ ...pad, ...pads[index] })),
        patterns: kit.patterns.map((pattern) => ({
            ...pattern,
            tracks: pattern.tracks.map((track) => ({
                ...track,
                steps: track.steps.map((step, stepIndex) => {
                    const edit = edits.find(
                        (candidate) => candidate.padIndex === track.padIndex && candidate.stepIndex === stepIndex
                    );
                    return edit ? { ...step, active: true, ...edit.step } : step;
                }),
            })),
        })),
    };
}

function lightsAt(kit: ToasterKit, currentStep: number) {
    return getToasterStepLights({ deviceId: DEVICE_ID, kit, currentStep });
}

describe('getToasterStepLights', () => {
    it("lights each pad the step sounds at its hit's velocity", () => {
        const kit = kitWith([
            { padIndex: 0, stepIndex: 2, step: { velocity: 1 } },
            { padIndex: 5, stepIndex: 2, step: { velocity: 0.5 } },
        ]);

        const lights = lightsAt(kit, 2);

        expect(lights.map((light) => light.padIndex)).toEqual([0, 5]);
        expect(lights[0]?.strength).toBeCloseTo(1, 2);
        expect(lights[1]?.strength).toBeCloseTo(0.5, 2);
        expect(lightsAt(kit, 3)).toEqual([]);
    });

    it('lights a ratcheted step once, at the strength of its first hit', () => {
        const kit = kitWith([{ padIndex: 0, stepIndex: 0, step: { velocity: 1, retriggerCount: 3 } }]);

        expect(lightsAt(kit, 0)).toEqual([{ padIndex: 0, strength: 1 }]);
    });

    it.each([
        ['a probability step', { probability: 0.99 }],
        ['a first-pass step', { condition: 'first' as const }],
        ['a later-pass step', { condition: 'not-first' as const }],
        ['a fill step', { condition: 'fill' as const }],
        ['a not-fill step', { condition: 'not-fill' as const }],
    ])('leaves %s dark, since whether it sounded is not published', (_name, step) => {
        expect(lightsAt(kitWith([{ padIndex: 0, stepIndex: 0, step }]), 0)).toEqual([]);
    });

    it('leaves a muted pad dark', () => {
        expect(lightsAt(kitWith([{ padIndex: 0, stepIndex: 0, step: {} }], { 0: { muted: true } }), 0)).toEqual([]);
    });

    it("leaves a pad silenced by another pad's solo dark and lights the soloed one", () => {
        const kit = kitWith(
            [
                { padIndex: 0, stepIndex: 0, step: {} },
                { padIndex: 1, stepIndex: 0, step: {} },
            ],
            { 1: { soloed: true } }
        );

        expect(lightsAt(kit, 0).map((light) => light.padIndex)).toEqual([1]);
    });

    it('lights the morphed pattern: the B step from the midpoint, at the velocity between the two', () => {
        const kit = kitWith([]);
        const [source] = kit.patterns;
        if (!source) {
            throw new Error('The default kit has a pattern');
        }
        const target = {
            ...source,
            id: 'morph-target',
            tracks: source.tracks.map((track) => ({
                ...track,
                steps: track.steps.map((step) => ({ ...step, active: true, velocity: 0.4 })),
            })),
        };
        const morphedTo = (position: number): ToasterKit => ({
            ...kit,
            activePatternId: source.id,
            patterns: [
                {
                    ...source,
                    tracks: source.tracks.map((track) => ({
                        ...track,
                        steps: track.steps.map((step) => ({ ...step, active: false, velocity: 0.8 })),
                    })),
                },
                target,
            ],
            morph: { enabled: true, targetPatternId: target.id, position },
        });

        expect(lightsAt(morphedTo(0.25), 0)).toEqual([]);
        expect(lightsAt(morphedTo(0.5), 0)[0]).toEqual({ padIndex: 0, strength: 76 / 127 });
    });

    it("lights a hit at the strength the pattern's groove gives it", () => {
        const kit = kitWith([{ padIndex: 0, stepIndex: 0, step: { velocity: 1 } }]);
        const grooved = {
            ...kit,
            patterns: kit.patterns.map((pattern) => ({ ...pattern, stepsPerBar: 16 })),
        };
        createGrooveTemplate({
            id: 'step-light-pocket',
            name: 'Step light pocket',
            subdivision: '1/16',
            slots: [{ index: 0, timingOffset: 0, dynamicsOffset: -0.1 }],
            provenance: { type: 'user', sourceId: 'test' },
        });
        assignGrooveTemplate({
            consumerType: 'toaster-pattern',
            consumerId: `groove-consumer:${DEVICE_ID}:${grooved.activePatternId}`,
            templateId: 'step-light-pocket',
            amount: 1,
        });

        expect(lightsAt(grooved, 0)).toEqual([{ padIndex: 0, strength: 114 / 127 }]);

        grooveTemplateStore.set(defaultGrooveTemplateState);
    });

    it('follows a track that loops inside the pattern', () => {
        const kit = kitWith([{ padIndex: 0, stepIndex: 1, step: {} }]);
        const looped = {
            ...kit,
            patterns: kit.patterns.map((pattern) => ({
                ...pattern,
                tracks: pattern.tracks.map((track) => ({ ...track, stepsOverride: 3 })),
            })),
        };

        expect(lightsAt(looped, 4).map((light) => light.padIndex)).toEqual([0]);
    });
});
