import { type SendAuditionFeederPlan } from '#/modules/Arrangement/stores';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { readNativeEngineIncarnation } from '../../repositories/nativeEngineIncarnation';
import { type NativeGraphAvailability } from '../../repositories/nativeGraph/probeNativeGraphTransport';
import { nativeEnginePlayheadFeed } from '../livePlayback/nativeEnginePlayheadFeedState';

import { buildNativeOfflineGraphCommands } from './buildNativeOfflineGraphCommands';
import { type captureOfflineRenderInput } from './captureOfflineRenderInput';

export type NativeOfflineGraphCommandOverride = Readonly<{
    stripCommands: readonly AudioGraphCommand[];
    routingCommands: readonly AudioGraphCommand[];
}>;

type ResolveNativeOfflineGraphCommandsInput = Readonly<{
    graphCommands?: NativeOfflineGraphCommandOverride;
    receipt?: Pick<Extract<NativeGraphAvailability, { available: true }>, 'engineIncarnation'>;
    renderableTracks: Parameters<typeof buildNativeOfflineGraphCommands>[0]['renderableTracks'];
    projectTracks?: Parameters<typeof buildNativeOfflineGraphCommands>[0]['projectTracks'];
    captured?: Pick<ReturnType<typeof captureOfflineRenderInput>, 'nativeDevices' | 'renderContext'> & {
        scheduling?: Pick<ReturnType<typeof captureOfflineRenderInput>['scheduling'], 'savedDetectorRoute'>;
    };
    contributingTrackIds: ReadonlySet<string>;
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    sendAudition?: SendAuditionFeederPlan;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
}>;

/** Uses caller-built strip/routing batches when supplied, else builds Mixdown's own graph batches. */
export function resolveNativeOfflineGraphCommands(input: ResolveNativeOfflineGraphCommandsInput) {
    if (input.graphCommands !== undefined) {
        return input.graphCommands;
    }
    let engineIncarnation = readNativeEngineIncarnation(nativeEnginePlayheadFeed.reading?.engineIncarnation) ?? '';
    if (input.receipt !== undefined) {
        engineIncarnation = input.receipt.engineIncarnation ?? '';
    }
    return buildNativeOfflineGraphCommands({
        renderableTracks: input.renderableTracks,
        projectTracks: input.projectTracks,
        captured: input.captured,
        savedDetectorRoute: input.captured?.scheduling?.savedDetectorRoute,
        engineIncarnation,
        contributingTrackIds: input.contributingTrackIds,
        soloGatedByTrackId: input.soloGatedByTrackId,
        sendAudition: input.sendAudition,
        vcaMultiplierByTrackId: input.vcaMultiplierByTrackId,
    });
}
