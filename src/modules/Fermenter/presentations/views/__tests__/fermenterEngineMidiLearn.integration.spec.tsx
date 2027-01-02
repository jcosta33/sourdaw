/**
 * The engines' knobs offer MIDI learn when the row draws them with the panel's knob.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { midiLearnStore } from '#/modules/ControlSurface/stores';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { SourceRow } from '../../components/SourceRow';
import { FermenterDeviceContext } from '../FermenterDeviceContext';
import { MacroReachKnob } from '../MacroReachKnob';

// MIDI learn is offered only where there is MIDI input, which jsdom lacks.
vi.mock('#/utils/platformCapabilities', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/utils/platformCapabilities')>();
    return {
        ...actual,
        getPlatformCapabilities: () => ({ ...actual.getPlatformCapabilities(), hasMidiInput: true }),
    };
});

const DEVICE = 'fermenter-engine-midi-learn';

function renderRow(oscEngine: number): void {
    render(
        <FermenterDeviceContext value={DEVICE}>
            <SourceRow rotaryKnob={MacroReachKnob} patch={{ ...DEFAULT_PATCH, oscEngine }} onParam={vi.fn()} />
        </FermenterDeviceContext>
    );
}

const knob = (name: string) => screen.getByRole('slider', { name });

describe("MIDI learn on the engines' knobs", () => {
    afterEach(() => {
        cleanup();
    });

    it.each([
        [2, 'FM feedback', 'fmFeedback'],
        [2, 'FM depth', 'fmModAmount'],
        [2, 'Operator 1 ratio', 'fmRatio1'],
        [2, 'Operator 4 level', 'fmLevel4'],
        [3, 'String damping', 'ksDamping'],
        [4, 'Granular density', 'grainDensity'],
        [5, 'Additive tilt', 'additiveTilt'],
        [6, 'Sampler start', 'samplerStart'],
    ])('on engine %s arms MIDI learn on %s for %s, then disarms', (oscEngine, name, paramId) => {
        renderRow(oscEngine);

        fireEvent.contextMenu(knob(name));

        expect(midiLearnStore.value?.learningTarget).toEqual({
            targetType: 'fermenterGlobalParam',
            deviceId: DEVICE,
            paramId,
        });
        fireEvent.contextMenu(knob(name));
        expect(midiLearnStore.value?.isLearning).toBe(false);
    });
});
