import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { buildNativeOfflineGraphCommands } from './buildNativeOfflineGraphCommands';
import { type captureOfflineRenderInput } from './captureOfflineRenderInput';

export type NativeOfflineGraphCommandOverride = Readonly<{
    stripCommands: readonly AudioGraphCommand[];
    routingCommands: readonly AudioGraphCommand[];
}>;

type ResolveNativeOfflineGraphCommandsInput = Readonly<{
    graphCommands?: NativeOfflineGraphCommandOverride;
    renderableTracks: Parameters<typeof buildNativeOfflineGraphCommands>[0]['renderableTracks'];
    projectTracks?: Parameters<typeof buildNativeOfflineGraphCommands>[0]['projectTracks'];
    captured?: Pick<ReturnType<typeof captureOfflineRenderInput>, 'nativeDevices' | 'renderContext'>;
    contributingTrackIds: ReadonlySet<string>;
    soloGatedByTrackId: ReadonlyMap<string, boolean>;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
}>;

/** Uses caller-built strip/routing batches when supplied, else builds Mixdown's own graph batches. */
export function resolveNativeOfflineGraphCommands(input: ResolveNativeOfflineGraphCommandsInput) {
    if (input.graphCommands !== undefined) {
        return input.graphCommands;
    }
    return buildNativeOfflineGraphCommands({
        renderableTracks: input.renderableTracks,
        projectTracks: input.projectTracks,
        captured: input.captured,
        contributingTrackIds: input.contributingTrackIds,
        soloGatedByTrackId: input.soloGatedByTrackId,
        vcaMultiplierByTrackId: input.vcaMultiplierByTrackId,
    });
}
