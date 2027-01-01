import { trackStore } from '#/modules/Arrangement/stores';

import { type AudioGraphApplyResult, type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type createNativeLiveGraphBackend } from '../../repositories/nativeGraph/createNativeLiveGraphBackend';

import { latchedPedalCommands } from './latchedPedalCommands';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { replaceNativeChains } from './replaceNativeChains';
import { reportAttachedPlugins } from './reportAttachedPlugins';
import { sendNativeGrinderNeuralPatch } from './sendNativeGrinderNeuralPatch';
import { watchNativePluginAttachments } from './watchNativePluginAttachments';

/**
 * Every device a batch builds a body for, addressed the way a controller
 * addresses one.
 *
 * A topology batch states a whole chain on the command that creates its strip,
 * and the mapper registers each of those devices as it maps that command — so
 * a strip's chain is where a session start's bodies come from, and a bare
 * `insert-device` is the same thing for a batch that edits a chain it already
 * built. Both are read here so one reading serves every topology this function
 * sends.
 *
 * What the batch *asked for*, not what the engine reports: the reports arrive
 * after the batch, and a pedal has to be inside it.
 */
function builtDeviceAddresses(
    commands: readonly AudioGraphCommand[]
): readonly Readonly<{ trackId: string; deviceId: string }>[] {
    return commands.flatMap((command) => {
        if (command.kind === 'create-track-strip') {
            return command.devices.map((device) => ({ trackId: command.trackId, deviceId: device.id }));
        }
        if (command.kind === 'create-bus-strip') {
            return command.devices.map((device) => ({ trackId: command.busId, deviceId: device.id }));
        }
        if (command.kind === 'insert-device') {
            return [{ trackId: command.trackId, deviceId: command.device.id }];
        }
        return [];
    });
}

/**
 * What one whole-topology batch left behind.
 *
 * Three outcomes rather than two, because a caller with a topology already
 * installed has to know whether this batch touched it. `refused` is a batch the
 * engine never began: `map_batch` builds the mapping on a clone of the registry
 * and commits it only on success, so a `rejected` result leaves whatever was
 * installed exactly as it was — and so does material registration that never
 * reached an apply at all. `unreconciled` is the half-applied case, where the
 * graph is neither the batch's nor the one before it.
 */
export type TopologyBatchOutcome =
    | Readonly<{
          outcome: 'applied';
          result: Extract<AudioGraphApplyResult, { application: 'applied' }>;
          commands: readonly AudioGraphCommand[];
          countInMaps?: Readonly<{
              loopEnabled: boolean;
              admittedBatch: number;
              authoredLoopFramesMatch?: boolean;
          }>;
      }>
    | Readonly<{ outcome: 'refused'; reason: string }>
    | Readonly<{ outcome: 'unreconciled'; reason: string }>;

/**
 * Send one whole-topology batch: its material, then the batch that names it,
 * then whatever it says it attached.
 *
 * Every topology a session sends goes through here, so the ordering contract
 * holds for a re-send exactly as it does for the first batch, and no route
 * drops an attach report. The registration is a memo lookup once the prime has
 * run (`primeNativeTimelineSamples`), which is what makes asking a second time
 * cost nothing.
 *
 * It replaces rather than adds. The native registry lives as long as the
 * process and has no remove-strip command, so an additive batch would collide
 * with its own strip ids the second time; replacing also means topology the
 * engineer changed between plays actually reaches the engine, rather than only
 * the transport doing so.
 *
 * Every body it builds comes up with its pedals raised, so the batch carries
 * the pedals the player is standing on behind the commands that build them
 * ({@link latchedPedalCommands}) rather than leaving them to a send behind this
 * task — the engine would render that round trip with the foot lifted. The
 * material registration reads the batch as projected: it looks for sample
 * material, and a controller carries none.
 */
function projectApplyCommands(commands: readonly AudioGraphCommand[]): readonly AudioGraphCommand[] {
    const projected = commands.map((command): AudioGraphCommand => {
        if (command.kind !== 'set-monitor-shadow') {
            return command;
        }
        return { ...command, shadowed: command.shadowed || nativeLiveGraphSession.auditionOwner !== null };
    });
    return [...projected, ...latchedPedalCommands(builtDeviceAddresses(commands))];
}

function readCountInMaps(
    result: Extract<AudioGraphApplyResult, { application: 'applied' }>,
    carriesMaps: boolean
):
    | Readonly<{ outcome: 'none' }>
    | Readonly<{
          outcome: 'ok';
          countInMaps: { loopEnabled: boolean; admittedBatch: number; authoredLoopFramesMatch?: boolean };
      }>
    | Readonly<{ outcome: 'unreconciled'; reason: string }> {
    if (!carriesMaps) {
        return { outcome: 'none' };
    }
    const { loopEnabled, admittedBatch, authoredLoopFramesMatch } = result;
    if (
        typeof loopEnabled !== 'boolean' ||
        typeof admittedBatch !== 'number' ||
        !Number.isSafeInteger(admittedBatch) ||
        admittedBatch <= 0
    ) {
        return { outcome: 'unreconciled', reason: 'Native topology did not report its transport maps fence' };
    }
    const countInMaps: { loopEnabled: boolean; admittedBatch: number; authoredLoopFramesMatch?: boolean } = {
        loopEnabled,
        admittedBatch,
    };
    if (typeof authoredLoopFramesMatch === 'boolean') {
        countInMaps.authoredLoopFramesMatch = authoredLoopFramesMatch;
    }
    return { outcome: 'ok', countInMaps };
}

export async function applyTopologyBatch(input: {
    backend: ReturnType<typeof createNativeLiveGraphBackend>;
    commands: readonly AudioGraphCommand[];
}): Promise<TopologyBatchOutcome> {
    const { backend } = input;
    const session = { backend: nativeLiveGraphSession.backend, epoch: nativeLiveGraphSession.rearmEpoch };
    const project = trackStore.value;
    const commands = projectApplyCommands(input.commands);
    watchNativePluginAttachments();
    const result = await backend.apply({ schemaVersion: 1, replaceTopology: true, commands });
    // A batch that starts the engine takes over the plugin instances loaded
    // before there was one — reported to their devices as loaded but processing
    // no audio, and corrected nowhere else. Reported before the session
    // bookkeeping, because a device told late has already been read as degraded.
    //
    // Ahead of the acceptance checks, as every other route reports, because the
    // native Crumbs attach pass runs *before* the batch is mapped: a batch the
    // ring or the mapper then refuses has still taken those instances and names
    // them. Judging acceptance first would drop the only report of an attach
    // this Play will get, leaving the sampler on Web Audio with the engine
    // holding it. The plugin half is unaffected — its attach is behind the
    // fence, and both `markAttachedInstances` and `spliceInstancesAttachedBy`
    // read applied answers only.
    reportAttachedPlugins(result);
    const carriesMaps = commands.some((command) => command.kind === 'set-transport-maps');
    if (result.acceptance === 'rejected') {
        if (carriesMaps && result.admissionUnknown) {
            return { outcome: 'unreconciled', reason: result.reason };
        }
        return { outcome: 'refused', reason: result.reason };
    }
    if (result.application !== 'applied') {
        return { outcome: 'unreconciled', reason: result.reason };
    }
    const mapsOutcome = readCountInMaps(result, carriesMaps);
    if (mapsOutcome.outcome === 'unreconciled') {
        return mapsOutcome;
    }
    if (result.grinderModels?.length) {
        try {
            await sendNativeGrinderNeuralPatch({ kind: 'drain', backend, result, session });
            if (trackStore.value !== project) {
                return { outcome: 'unreconciled', reason: 'Native NAM project changed during callback drain' };
            }
        } catch (error) {
            return { outcome: 'unreconciled', reason: error instanceof Error ? error.message : String(error) };
        }
    }
    // Replaced rather than merged: this batch tore every strip down inside its
    // own fence, so a strip missing from these reports is a strip the engine no
    // longer has, and a mirror addressing one must find nothing.
    replaceNativeChains(result.reports);
    if (mapsOutcome.outcome === 'ok') {
        return { outcome: 'applied', result, commands, countInMaps: mapsOutcome.countInMaps };
    }
    return { outcome: 'applied', result, commands };
}
