import { useEffect, useState } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';

import { A4_REFERENCE_PARAM_ID, DEFAULT_A4_REFERENCE_HZ } from '../../models/A4Reference';
import { type DisplayMode } from '../../models/TunerState';
import { getTunerState, tunerStore } from '../../stores/tunerStore';
import { createA4ReferenceControl } from '../../useCases/createA4ReferenceControl';
import { setDisplayMode } from '../../useCases/setDisplayMode';
import { presentPitch } from '../views/presentPitch';

import { useTunerScaleImport } from './useTunerScaleImport';

/**
 * The reference this device's DSP is actually tuning to.
 *
 * Read from the authoritative device row rather than from `tunerStore` so the
 * readout cannot disagree with the engine: `a4_hz` is what the worklet was sent
 * and what a strip rebuild replays, and a panel-local mirror would survive
 * neither a project reload nor an undo. Returns a plain number so
 * `useStoreSelector`'s `Object.is` cache holds across unrelated track edits.
 */
export function selectA4Reference(state: TrackStoreState | null, deviceId: string): number {
    for (const track of state?.tracks ?? []) {
        for (const device of track.devices) {
            if (device.id === deviceId) {
                return device.parameterValues[A4_REFERENCE_PARAM_ID] ?? DEFAULT_A4_REFERENCE_HZ;
            }
        }
    }

    return DEFAULT_A4_REFERENCE_HZ;
}

export function useTunerPanel(deviceId: string) {
    // Keep the derived pitch uncached for same-reference store snapshots.
    'use no memo';
    // Subscribe to this device's instance only — a whole-record subscription would
    // re-render every mounted TunerPanel on any device's telemetry tick (the
    // producer polls via requestAnimationFrame, ~60/s on a 60 Hz display).
    const state = useStoreSelector(tunerStore, (instances) => instances?.[deviceId] ?? getTunerState(deviceId));
    const storedA4Reference = useStoreSelector(trackStore, (tracks) => selectA4Reference(tracks, deviceId));
    // Held only for the duration of a knob drag. The transient half writes the
    // engine and not the project, so the device row does not move until
    // release. The readout follows the engine during the drag, then resumes
    // reading the project so undo and peer edits are reflected.
    const [previewA4Reference, setPreviewA4Reference] = useState<number | undefined>();
    const [a4ControlState, setA4ControlState] = useState(() => ({
        deviceId,
        control: createA4ReferenceControl(deviceId, setPreviewA4Reference),
    }));
    if (a4ControlState.deviceId !== deviceId) {
        setA4ControlState({
            deviceId,
            control: createA4ReferenceControl(deviceId, setPreviewA4Reference),
        });
    }
    const a4Control = a4ControlState.control;

    useEffect(() => a4Control.connect(), [a4Control]);

    const scaleImport = useTunerScaleImport(deviceId);
    const pitch = presentPitch(state);
    const a4Reference = previewA4Reference ?? storedA4Reference;

    const changeA4Reference = (value: number, isTransient?: boolean): void => {
        // Whole hertz: the descriptor declares `a4_hz` continuous, so the panel
        // is what quantises, and a fractional reference would land in the
        // project file.
        const hz = Math.round(value);
        a4Control.change(hz, isTransient);
    };

    const cancelA4Gesture = (): void => {
        a4Control.cancel();
    };

    const changeDisplayMode = (mode: DisplayMode): void => {
        setDisplayMode(deviceId, mode);
    };

    return {
        state,
        pitch,
        a4Reference,
        a4GestureAuthority: a4Control.gestureAuthority,
        scaleImport,
        changeA4Reference,
        cancelA4Gesture,
        changeDisplayMode,
    };
}

export type TunerPanelModel = ReturnType<typeof useTunerPanel>;
