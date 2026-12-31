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
    await autoLoadLevainSamples(deviceId, port, instrumentId, signal, undefined, 'none');
}
