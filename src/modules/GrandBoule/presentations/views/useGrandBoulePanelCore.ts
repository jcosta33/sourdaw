import { useEffect, useRef } from 'react';

import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';

import { createGrandBouleStore, defaultGrandBouleState } from '../../stores/grandBouleStore';
import { applyGrandBouleMorphState } from '../../useCases/applyGrandBouleMorphState';
import { syncMidiCalibrationToEngine } from '../../useCases/calibrateGrandBouleMidi/syncMidiCalibrationToEngine';
import { hydrateGrandBouleConfigFromProject } from '../../useCases/hydrateGrandBouleConfigFromProject';
import { resolveGrandBouleEngine } from '../../useCases/resolveGrandBouleEngine';
import { useGrandBouleRuntime } from '../hooks/useGrandBouleRuntime';

import { findProjectDevice } from './grandBoulePanelModel';

export function useGrandBoulePanelCore(deviceId: string) {
    // Project ownership and runtime readiness change independently.
    const trackState = useStore(trackStore, defaultTrackState);
    const { trackId, projectParameterValues } = findProjectDevice(trackState.tracks, deviceId);
    const runtimeControls = useGrandBouleRuntime(trackId, deviceId);
    const engine = resolveGrandBouleEngine({
        deviceId,
        tracks: trackState.tracks,
        runtimeControls,
    });
    // Keep the live value typed without a non-null assertion.
    const store = createGrandBouleStore(deviceId);
    const state = useStore(store, defaultGrandBouleState);

    // The pedal subscriber dispatches through use cases that need the live
    // engine/store. Mirror them into refs and read
    // `*.current` inside the long-lived subscription rather than closing over a
    // stale value.
    const engineRef = useRef(engine);
    const storeRef = useRef(store);
    useEffect(() => {
        engineRef.current = engine;
        storeRef.current = store;
    }, [engine, store]);

    // Seed the session config from project truth before the user can touch a Mix
    // knob. `projectTrackToLiveStrip` restores the engine from the same values on
    // project open, so without this the panel would draw its module defaults over a
    // correctly-restored piano and the first knob move would persist the default.
    useEffect(() => {
        hydrateGrandBouleConfigFromProject(deviceId);
    }, [
        deviceId,
        projectParameterValues?.lidPosition,
        projectParameterValues?.masterGain,
        projectParameterValues?.micPosition,
        projectParameterValues?.soundboardSend,
        projectParameterValues?.sympatheticSend,
    ]);

    // On mount (or when the engine becomes available), dispatch the active
    // piano model's parameters so the DSP matches the UI from the start.
    const engineReady = engine.isReady();
    // eslint-disable-next-line sourdaw/no-useeffect-derived-state -- side-effectful use-case call triggered by engine readiness, not state derivation
    useEffect(() => {
        if (!engineReady) {
            return;
        }
        const currentMorph = storeRef.current.value?.morph;
        if (currentMorph) {
            applyGrandBouleMorphState(engineRef.current, currentMorph);
        }
        // The two engine-consumed calibration values live on the store, which
        // outlives any one engine instance (`storesByDevice` is a module Map).
        // A device node rebuilt underneath a calibrated panel comes up on the
        // DSP defaults, so re-push them rather than leaving the readout
        // describing a piano that is not playing.
        syncMidiCalibrationToEngine({ engine: engineRef.current, store: storeRef.current });
    }, [engineReady, runtimeControls]);

    return { engine, store, state, engineReady, engineRef, storeRef, projectParameterValues, runtimeControls };
}
