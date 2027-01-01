import { findMatchingGrandBoulePresetId } from '../../useCases/findMatchingGrandBoulePresetId';
import { listGrandBoulePresets } from '../../useCases/listGrandBoulePresets';

import { createGrandBoulePanelActions } from './grandBoulePanelActions';
import { velocityCurveReadout } from './grandBoulePanelModel';
import { useGrandBoulePanelCore } from './useGrandBoulePanelCore';
import { useGrandBoulePanelEditor } from './useGrandBoulePanelEditor';
import { useGrandBoulePanelNotes } from './useGrandBoulePanelNotes';

export function useGrandBoulePanel(deviceId: string) {
    const core = useGrandBoulePanelCore(deviceId);
    const notes = useGrandBoulePanelNotes({
        deviceId,
        engine: core.engine,
        store: core.store,
        storeRef: core.storeRef,
    });
    const editor = useGrandBoulePanelEditor();

    const { config, parameters, pedals, morph, temperament, midiCalibration, perNoteOverrides } = core.state;
    const presets = listGrandBoulePresets();
    const matchingPresetId = findMatchingGrandBoulePresetId(parameters);
    const analyser = core.engineReady ? core.engine.getAnalyserNode() : null;
    const engineSampleRate = core.engineReady ? core.engine.sampleRate() : undefined;
    const actions = createGrandBoulePanelActions({
        deviceId,
        engine: core.engine,
        store: core.store,
        perNoteOverrides,
        resetNotes: notes.resetNotes,
    });

    return {
        deviceId,
        engine: core.engine,
        store: core.store,
        state: core.state,
        engineReady: core.engineReady,
        analyser,
        engineSampleRate,
        config,
        parameters,
        pedals,
        morph,
        temperament,
        midiCalibration,
        perNoteOverrides,
        presets,
        matchingPresetId,
        velocityReadout: velocityCurveReadout(parameters.velocityCurve),
        ...notes,
        ...editor,
        actions,
    };
}

export type GrandBoulePanelModel = ReturnType<typeof useGrandBoulePanel>;
