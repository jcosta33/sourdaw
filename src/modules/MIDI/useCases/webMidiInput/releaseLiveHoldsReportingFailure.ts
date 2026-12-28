import { logger } from '#/infra/logger/appLogger';
import { type releaseNativeLiveHolds } from '#/modules/AudioEngine/useCases';

export type LiveHoldRelease = Parameters<typeof releaseNativeLiveHolds>[0];

export type LiveHoldReleaseDependencies = Readonly<{
    releaseNativeLiveHolds: typeof releaseNativeLiveHolds;
}>;

/**
 * Ask the engine to let go what the player holds on the hosted instrument, and
 * report a release the session could not carry through the `[MIDI]` log. The
 * engine owns what is held and owes the retry, so nothing is kept here.
 */
export async function releaseLiveHoldsReportingFailure(
    deps: LiveHoldReleaseDependencies,
    request: LiveHoldRelease
): Promise<void> {
    try {
        await deps.releaseNativeLiveHolds(request);
    } catch (error) {
        logger.warn('[MIDI] Releasing the live holds on a hosted instrument failed:', request, error);
    }
}
