import { type GrandBoulePerNoteMap, type GrandBoulePerNoteValues } from '../../models/GrandBoulePerNoteParams';
import { type TemperamentIndex } from '../../stores/grandBouleStore';
import type { createGrandBouleStore } from '../../stores/grandBouleStore';
import { resetMidiCalibration } from '../../useCases/calibrateGrandBouleMidi/resetMidiCalibration';
import { setCcSmoothingMs } from '../../useCases/calibrateGrandBouleMidi/setCcSmoothingMs';
import { setSustainThreshold } from '../../useCases/calibrateGrandBouleMidi/setSustainThreshold';
import { setVelocityCeiling } from '../../useCases/calibrateGrandBouleMidi/setVelocityCeiling';
import { setVelocityCurveExponent } from '../../useCases/calibrateGrandBouleMidi/setVelocityCurveExponent';
import { setVelocityFloor } from '../../useCases/calibrateGrandBouleMidi/setVelocityFloor';
import { loadGrandBoulePreset } from '../../useCases/loadGrandBoulePreset';
import { panicGrandBoule } from '../../useCases/panicGrandBoule';
import { type ResolvedGrandBouleEngine } from '../../useCases/resolveGrandBouleEngine';
import { setGrandBouleAttackBite } from '../../useCases/setGrandBouleAttackBite';
import { setGrandBouleMasterGain } from '../../useCases/setGrandBouleMasterGain';
import { setGrandBouleMorphBalance } from '../../useCases/setGrandBouleMorphBalance';
import { setGrandBouleMorphEnabled } from '../../useCases/setGrandBouleMorphEnabled';
import { setGrandBouleMorphModel } from '../../useCases/setGrandBouleMorphModel';
import { setGrandBouleMorphPosition } from '../../useCases/setGrandBouleMorphPosition';
import { resetGrandBoulePerNoteParams } from '../../useCases/setGrandBoulePerNoteParam/resetGrandBoulePerNoteParams';
import { setGrandBoulePerNoteParam } from '../../useCases/setGrandBoulePerNoteParam/setGrandBoulePerNoteParam';
import { setGrandBouleRadiationParam } from '../../useCases/setGrandBouleRadiationParam';
import { setGrandBouleSostenuto } from '../../useCases/setGrandBouleSostenuto';
import { setGrandBouleSoundboardSend } from '../../useCases/setGrandBouleSoundboardSend';
import { setGrandBouleStretchAmount } from '../../useCases/setGrandBouleStretchAmount';
import { setGrandBouleSustain } from '../../useCases/setGrandBouleSustain';
import { setGrandBouleSympatheticSend } from '../../useCases/setGrandBouleSympatheticSend';
import { setGrandBouleTemperament } from '../../useCases/setGrandBouleTemperament';
import { setGrandBouleUnaCorda } from '../../useCases/setGrandBouleUnaCorda';
import { setGrandBouleVelocityCurve } from '../../useCases/setGrandBouleVelocityCurve';

type GrandBoulePanelActionContext = {
    deviceId: string;
    engine: ResolvedGrandBouleEngine;
    store: ReturnType<typeof createGrandBouleStore>;
    perNoteOverrides: GrandBoulePerNoteMap;
    resetNotes: () => void;
};

export function createGrandBouleVoiceActions(context: GrandBoulePanelActionContext) {
    const { deviceId, engine, store, resetNotes } = context;
    return {
        loadPreset: (presetId: string) => loadGrandBoulePreset({ deviceId, engine, store, presetId }),
        panic: () => {
            panicGrandBoule({ engine });
            resetNotes();
        },
        setMasterGain: (gain: number, isTransient?: boolean) =>
            setGrandBouleMasterGain({ deviceId, engine, store, gain, isTransient }),
        setSoundboardSend: (amount: number, isTransient?: boolean) =>
            setGrandBouleSoundboardSend({ deviceId, engine, store, amount, isTransient }),
        setSympatheticSend: (amount: number, isTransient?: boolean) =>
            setGrandBouleSympatheticSend({ deviceId, engine, store, amount, isTransient }),
        setLidPosition: (value: number, isTransient?: boolean) =>
            setGrandBouleRadiationParam({
                deviceId,
                engine,
                store,
                paramId: 'lidPosition',
                value,
                isTransient,
            }),
        setMicPosition: (value: number) =>
            setGrandBouleRadiationParam({ deviceId, engine, store, paramId: 'micPosition', value }),
        setStretch: (amount: number) => setGrandBouleStretchAmount({ engine, store, amount }),
        setAttackBite: (amount: number) => setGrandBouleAttackBite({ engine, store, amount }),
        setVelocityCurve: (exponent: number, isTransient?: boolean) =>
            setGrandBouleVelocityCurve({ deviceId, engine, store, exponent, isTransient }),
    };
}

export function createGrandBouleEditorActions(context: GrandBoulePanelActionContext) {
    const { deviceId, engine, store, perNoteOverrides } = context;
    const setPerNoteMap = (next: GrandBoulePerNoteMap): void => {
        const state = store.value;
        if (state !== null) {
            store.set({ ...state, perNoteOverrides: next });
        }
    };

    return {
        setSustain: (position: number) => setGrandBouleSustain({ engine, store, position }),
        setUnaCorda: (engaged: boolean) => setGrandBouleUnaCorda({ engine, store, engaged }),
        setSostenuto: (engaged: boolean) => setGrandBouleSostenuto({ engine, store, engaged }),
        setTemperament: (temperament: TemperamentIndex) => setGrandBouleTemperament({ deviceId, store, temperament }),
        setMorphPosition: (morphPosition: number, isTransient?: boolean) =>
            setGrandBouleMorphPosition({ deviceId, engine, store, morphPosition, isTransient }),
        setMorphBalance: (balance: number, isTransient?: boolean) =>
            setGrandBouleMorphBalance({ deviceId, engine, store, balance, isTransient }),
        setMorphModel: (slot: 'modelA' | 'modelB', modelId: string) =>
            setGrandBouleMorphModel({ deviceId, engine, store, slot, modelId }),
        setMorphEnabled: (enabled: boolean) => setGrandBouleMorphEnabled({ deviceId, engine, store, enabled }),
        setVelocityCurveExponent: (value: number) => setVelocityCurveExponent({ store, value }),
        setVelocityFloor: (value: number) => setVelocityFloor({ store, value }),
        setVelocityCeiling: (value: number) => setVelocityCeiling({ store, value }),
        setCcSmoothingMs: (value: number) => setCcSmoothingMs({ engine, store, value }),
        setSustainThreshold: (value: number) => setSustainThreshold({ engine, store, value }),
        resetMidiCalibration: () => resetMidiCalibration({ engine, store }),
        setPerNoteParam: (key: number, param: keyof GrandBoulePerNoteValues, value: number) =>
            setGrandBoulePerNoteParam({
                engine,
                store,
                key,
                param,
                value,
                perNoteMap: perNoteOverrides,
                setPerNoteMap,
            }),
        resetPerNote: (key: number) =>
            resetGrandBoulePerNoteParams({
                engine,
                store,
                key,
                perNoteMap: perNoteOverrides,
                setPerNoteMap,
            }),
    };
}

export function createGrandBoulePanelActions(context: GrandBoulePanelActionContext) {
    return {
        ...createGrandBouleVoiceActions(context),
        ...createGrandBouleEditorActions(context),
    };
}
