import { type WiredSidechainDetectorRoute } from './collectWiredSidechainDetectorRoutes';

/**
 * The strips a freeze or bounce render honours the mute of: only post-fader sidechain
 * key sources whose detector feed it wires. Pre-fader keys tap upstream of the mute
 * node (`preFaderTap`), while post-fader keys tap after mute; every other strip is
 * force-unmuted, because the render's output is deliverable audio.
 */
export function resolveMuteHonoringTrackIds(wiredDetectorRoutes: readonly WiredSidechainDetectorRoute[]): Set<string> {
    return new Set(
        wiredDetectorRoutes.filter((route) => route.tap !== 'pre-fader').map((route) => route.sourceTrackId)
    );
}
