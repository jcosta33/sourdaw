/**
 * Which of the engines' knobs offer MIDI learn when the row draws them with the panel's knob.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { midiLearnStore } from '#/modules/ControlSurface/stores';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { SourceRow } from '../../components/SourceRow';
import { MacroReachKnob } from '../MacroReachKnob';

// MIDI learn is offered only where there is MIDI input, which jsdom lacks.
vi.mock('#/utils/platformCapabilities', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/platformCapabilities')>();
    return {
        ...actual,
        getPlatformCapabilities: () => ({ ...actual.getPlatformCapabilities(), hasMidiInput: true }),
    };
});

function renderRow(oscEngine: number): void {
    render(<SourceRow rotaryKnob={MacroReachKnob} patch={{ ...DEFAULT_PATCH, oscEngine }} onParam={vi.fn()} />);
}

const knob = (name: string) => screen.getByRole('slider', { name });

describe("MIDI learn on the engines' knobs", () => {
    afterEach(() => {
        cleanup();
    });

    it.each([
        ['FM feedback', 'fmFeedback'],
        ['FM depth', 'fmModAmount'],
        ['Operator 1 ratio', 'fmRatio1'],
        ['Operator 4 level', 'fmLevel4'],
    ])('arms MIDI learn on %s for %s', (name, paramId) => {
        renderRow(2);

        fireEvent.contextMenu(knob(name));

        expect(midiLearnStore.value?.learningTarget).toEqual({ targetType: 'fermenterGlobalParam', paramId });
        fireEvent.contextMenu(knob(name));
        expect(midiLearnStore.value?.isLearning).toBe(false);
    });

    it.each([
        [3, 'String damping'],
        [4, 'Granular density'],
        [5, 'Additive tilt'],
        [6, 'Sampler start'],
    ])('offers none on engine %s: %s', (oscEngine, name) => {
        renderRow(oscEngine);

        fireEvent.contextMenu(knob(name));

        expect(midiLearnStore.value?.isLearning ?? false).toBe(false);
    });
});
