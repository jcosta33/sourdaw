import { LEVAIN_MACRO_PARAM_IDS, type LevainMacroParamId } from '../models/LevainMacros';

import { autoLoadLevainSamples } from './autoLoadSamples';
import { captureOfflineLevain } from './captureOfflineLevain';
import { projectLevainPatchToEngineParameters } from './projectLevainPatchToEngineParameters';

export type PrepareOfflineLevainInput = {
    /** Id of the device being rendered; keys the patch that selects the instrument. */
    deviceId: string;
    /** Worklet port of the offline Levain instance. */
    port: MessagePort;
    /** Aborts the sample fetch on export cancellation or deadline. */
    signal?: AbortSignal;
    captured?: ReturnType<typeof captureOfflineLevain>;
};

const OFFLINE_MACRO_CC: Partial<Record<LevainMacroParamId, number>> = {
    macroDynamics: 1,
    macroExpression: 11,
    macroVibrato: 2,
};

const OFFLINE_MACRO_PARAM: Partial<Record<LevainMacroParamId, string>> = {
    macroTone: 'tone',
    macroAttack: 'attack',
    macroRelease: 'release',
};

function postSavedMacros(port: MessagePort, savedMacros: Partial<Record<LevainMacroParamId, number>>): void {
    for (const key of LEVAIN_MACRO_PARAM_IDS) {
        const value = savedMacros[key];
        if (value === undefined || key === 'macroSpace') {
            continue;
        }
        const cc = OFFLINE_MACRO_CC[key];
        if (cc !== undefined) {
            port.postMessage({ type: 'cc', cc, value: Math.round(value * 127) });
            continue;
        }
        if (key === 'macroTightness') {
            port.postMessage({ type: 'param', name: 'humanize', value: 1.0 - value });
            continue;
        }
        const paramName = OFFLINE_MACRO_PARAM[key];
        if (paramName !== undefined) {
            port.postMessage({ type: 'param', name: paramName, value });
        }
    }
}

/**
 * Give an offline Levain instance its context-local copy of the decoded bank
 * used by live registration, and resolve only after the worklet commits it.
 *
 * The offline render constructs its own Levain node and never registers it, so
 * neither half happened and every exported Levain track was wrong twice over.
 *
 * **Identity.** The loader includes the instrument identity in `beginSampleBank`.
 * Rust stages it with the PCM and zone map and applies it only when that bank
 * commits, so a failed replacement cannot recolour the still-sounding bank.
 *
 * **Zones.** Reuses the live loader rather than keeping a second implementation.
 * The main-thread decoded SAB cache avoids another fetch/decode pass, while the
 * fresh `OfflineAudioContext` uploads one separate Rust/WASM bank into its own
 * worklet scope. The loader stages that bank's zone tables, built off the render
 * thread, as `reserveZoneTables`, bounded `zoneTableChunk` messages and
 * `sealZoneTables`, then posts `commitSampleBank` and waits for
 * `sampleBankLoaded`; merely posting the commit is insufficient because offline
 * rendering outruns asynchronous setup. Errors remain keyed to the same device
 * id so export failures reach the user instead of disappearing into a log line.
 * No progress is written under that id: the live panel goes on showing the bank
 * it is playing.
 *
 * **Where the patch comes from.** The live patch when the session holds one, then
 * project truth, then the module default. Instrument identity rides
 * `Device.deviceState`; numeric patch fields ride `Device.parameterValues`. The
 * middle branch therefore reconstructs the complete saved engine state after a
 * reload. The default branch stays reachable for a device nobody has configured
 * and matches the state seeded by live registration.
 */
export async function prepareOfflineLevain({
    deviceId,
    port,
    signal,
    captured,
}: PrepareOfflineLevainInput): Promise<void> {
    const state = captured ?? captureOfflineLevain({ deviceId });
    const { instrumentId } = state.patch;

    for (const parameter of projectLevainPatchToEngineParameters(state.patch)) {
        port.postMessage({ type: 'param', ...parameter });
    }
    postSavedMacros(port, state.savedMacros);

    const loadedMicPositions = await autoLoadLevainSamples(deviceId, port, instrumentId, signal, undefined, 'none');
    const savedSpace = state.savedMacros.macroSpace;
    if (savedSpace === undefined || !loadedMicPositions) {
        return;
    }
    const roomIndex = loadedMicPositions.indexOf('room');
    if (roomIndex === -1) {
        return;
    }
    const closeIndex = loadedMicPositions.indexOf('close');
    if (closeIndex !== -1) {
        port.postMessage({ type: 'param', name: `mic_${closeIndex}_volume`, value: 1.0 - savedSpace * 0.5 });
    }
    port.postMessage({ type: 'param', name: `mic_${roomIndex}_volume`, value: savedSpace });
}
