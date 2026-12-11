/**
 * The composition root's route to the MIDI projections the audio engine reads
 * (#7685).
 *
 * The engine cannot import the MIDI module's machines, so each arrives through
 * this call. The registered-parameter fold is required, and the live producer
 * reads it from the `registeredParameterChase` port; this pins that the fold
 * the root passes is the one the port answers, by calling what landed.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { offlineMidiEventProjectorState } from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { configureOfflineMidiEventProjection } from '../configureOfflineMidiEventProjection';
import { offlineRenderCapturePorts } from '../offlineRender/offlineRenderCapturePorts';
import { registeredParameterChase } from '../registeredParameterChase';

afterEach(() => {
    offlineMidiEventProjectorState.projectClipControllers = null;
    offlineMidiEventProjectorState.projectChannelBend = null;
    offlineRenderCapturePorts.createMidiProjector = null;
    offlineRenderCapturePorts.createChordProjector = null;
});

describe('configureOfflineMidiEventProjection', () => {
    it('hands the registered-parameter fold to the port the live producer reads', () => {
        const fold = (messages: readonly { channel: number; controller: number; value: number }[]) =>
            messages.map((message) => ({ ...message, value: message.value + 1 }));

        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
            projectChasedRegisteredParameters: fold,
        });

        expect(registeredParameterChase.read('the spec')([{ channel: 0, controller: 6, value: 3 }])).toEqual([
            { channel: 0, controller: 6, value: 4 },
        ]);
    });
});
