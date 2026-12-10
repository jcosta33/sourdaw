/**
 * The composition root's route to the MIDI projections the audio engine reads
 * (#7685).
 *
 * The engine cannot import the MIDI module's machines, so each arrives through
 * this call, and a half-wired seam is silent: the registered-parameter fold
 * reads "unset" as "chase no RPN or NRPN state". This pins that the fold
 * arrives, by calling what landed.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { offlineMidiEventProjectorState } from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { configureOfflineMidiEventProjection } from '../configureOfflineMidiEventProjection';
import { offlineRenderCapturePorts } from '../offlineRender/offlineRenderCapturePorts';

afterEach(() => {
    offlineMidiEventProjectorState.projectChasedRegisteredParameters = null;
    offlineMidiEventProjectorState.projectClipControllers = null;
    offlineMidiEventProjectorState.projectChannelBend = null;
    offlineRenderCapturePorts.createMidiProjector = null;
    offlineRenderCapturePorts.createChordProjector = null;
});

describe('configureOfflineMidiEventProjection', () => {
    it('hands the registered-parameter fold to the state the live producer reads', () => {
        const fold = (messages: readonly { channel: number; controller: number; value: number }[]) =>
            messages.map((message) => ({ ...message, value: message.value + 1 }));

        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => () => 60,
            evaluateAutomationValue: () => 0,
            projectChasedRegisteredParameters: fold,
        } as unknown as Parameters<typeof configureOfflineMidiEventProjection>[0]);

        expect(
            offlineMidiEventProjectorState.projectChasedRegisteredParameters?.([
                { channel: 0, controller: 6, value: 3 },
            ])
        ).toEqual([{ channel: 0, controller: 6, value: 4 }]);
    });

    it('leaves the fold unset where the root passed none', () => {
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => () => 60,
            evaluateAutomationValue: () => 0,
        } as unknown as Parameters<typeof configureOfflineMidiEventProjection>[0]);

        expect(offlineMidiEventProjectorState.projectChasedRegisteredParameters).toBeNull();
    });
});
