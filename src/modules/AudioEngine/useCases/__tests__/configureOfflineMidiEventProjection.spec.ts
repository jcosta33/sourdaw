/**
 * The composition root's route to the MIDI projections the audio engine reads
 * (#7685).
 *
 * The engine cannot import the MIDI module's machines, so each arrives through
 * this call. This pins that each capture factory and projector slot receives
 * the function the root handed over. The registered-parameter fold is not
 * part of this call: the composition root fills its port itself.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { offlineMidiEventProjectorState } from '../../repositories/offlineScheduler/offlineMidiEventProjectorState';
import { configureOfflineMidiEventProjection } from '../configureOfflineMidiEventProjection';
import { offlineRenderCapturePorts } from '../offlineRender/offlineRenderCapturePorts';

type ConfigureInput = Parameters<typeof configureOfflineMidiEventProjection>[0];

describe('configureOfflineMidiEventProjection', () => {
    afterEach(() => {
        offlineRenderCapturePorts.createMidiProjector = null;
        offlineRenderCapturePorts.createChordProjector = null;
        offlineRenderCapturePorts.createAutomationEvaluator = null;
        offlineMidiEventProjectorState.createProjector = null;
        offlineMidiEventProjectorState.selectProbability = null;
        offlineMidiEventProjectorState.createChordPitchProjector = null;
        offlineMidiEventProjectorState.evaluateAutomationValue = null;
        offlineMidiEventProjectorState.resolveArticulationId = null;
        offlineMidiEventProjectorState.projectClipControllers = null;
        offlineMidiEventProjectorState.projectChannelBend = null;
    });

    it('gives the capture ports and projector slots the owner function each was handed', () => {
        const createProjector: ConfigureInput['createProjector'] = () => (input) => input.events;
        const selectProbability: ConfigureInput['selectProbability'] = () => true;
        const createChordPitchProjector: ConfigureInput['createChordPitchProjector'] = () => (input) => input.pitch;
        const evaluateAutomationValue: ConfigureInput['evaluateAutomationValue'] = () => 0;
        const createAutomationValueEvaluator: NonNullable<ConfigureInput['createAutomationValueEvaluator']> =
            () => () =>
                0;
        const resolveArticulationId: NonNullable<ConfigureInput['resolveArticulationId']> = () => null;
        const projectClipControllers: NonNullable<ConfigureInput['projectClipControllers']> = () => [];
        const projectChannelBend: NonNullable<ConfigureInput['projectChannelBend']> = () => [];

        configureOfflineMidiEventProjection({
            createProjector,
            selectProbability,
            createChordPitchProjector,
            evaluateAutomationValue,
            createAutomationValueEvaluator,
            resolveArticulationId,
            projectClipControllers,
            projectChannelBend,
        });

        expect(offlineRenderCapturePorts.createMidiProjector).toBe(createProjector);
        expect(offlineRenderCapturePorts.createChordProjector).toBe(createChordPitchProjector);
        expect(offlineRenderCapturePorts.createAutomationEvaluator).toBe(createAutomationValueEvaluator);
        expect(offlineMidiEventProjectorState.createProjector).toBe(createProjector);
        expect(offlineMidiEventProjectorState.selectProbability).toBe(selectProbability);
        expect(offlineMidiEventProjectorState.createChordPitchProjector).toBe(createChordPitchProjector);
        expect(offlineMidiEventProjectorState.evaluateAutomationValue).toBe(evaluateAutomationValue);
        expect(offlineMidiEventProjectorState.resolveArticulationId).toBe(resolveArticulationId);
        expect(offlineMidiEventProjectorState.projectClipControllers).toBe(projectClipControllers);
        expect(offlineMidiEventProjectorState.projectChannelBend).toBe(projectChannelBend);
    });

    it('clears the optional slots when none was handed', () => {
        configureOfflineMidiEventProjection({
            createProjector: () => (input) => input.events,
            selectProbability: () => true,
            createChordPitchProjector: () => (input) => input.pitch,
            evaluateAutomationValue: () => 0,
        });

        expect(offlineRenderCapturePorts.createAutomationEvaluator).toBeNull();
        expect(offlineMidiEventProjectorState.resolveArticulationId).toBeNull();
        expect(offlineMidiEventProjectorState.projectClipControllers).toBeNull();
        expect(offlineMidiEventProjectorState.projectChannelBend).toBeNull();
    });
});
