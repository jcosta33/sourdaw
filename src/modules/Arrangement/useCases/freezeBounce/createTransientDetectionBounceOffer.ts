import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { readProductTransientSourceLimitSeconds } from '#/modules/ElasticAudio/useCases';
import { getSettledProjectId } from '#/modules/Project/stores';
import { readSecondsAtBeat } from '#/modules/Transport/stores';
import { type NotificationAction } from '#/utils/Notification/notificationEventBus';
import { TRACK_RENDER_CHANNEL_COUNT } from '#/utils/trackRenderChannelCount';

import { type Clip } from '../../models/Track';
import { trackStore } from '../../stores/trackStore';
import { getTakeLaneForTrack } from '../comping/getTakeLaneForTrack';
import { regionsOverlap } from '../comping/regionsOverlap';
import { resolveEffectiveCompRegions } from '../comping/resolveEffectiveCompRegions';

import { AUTO_TAIL_SECONDS } from './renderOffline';
import { resolveBounceSpan } from './resolveBounceSpan';

/** The longest file a bounce renders that detection can still read. */
function readLongestReadableBounceSeconds(): number {
    return readProductTransientSourceLimitSeconds({
        sampleRate: getAudioContext().sampleRate,
        channelCount: TRACK_RENDER_CHANNEL_COUNT,
    });
}

type ReadableBounce = { kind: 'readable'; trackId: string; clip: Clip };

/**
 * Whether bouncing the clip's track would print the clip into a file detection can read. A bounce
 * leaves out a muted clip and prints the chosen take where a comp or selected take covers the clip.
 * It bakes the track fader, so a fader at zero prints silence. It prints the active lane from its
 * first clip to its last, and its tail can add to that.
 */
function findReadableBounce(
    clipId: string
): ReadableBounce | { kind: 'muted' } | { kind: 'fader-zero' } | { kind: 'unreadable' } {
    const track = trackStore.value?.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    if (!track || !clip) {
        return { kind: 'unreadable' };
    }
    if (clip.muted) {
        return { kind: 'muted' };
    }
    if (track.gain <= 0) {
        return { kind: 'fader-zero' };
    }
    const lane = getTakeLaneForTrack(track.id);
    const compRegions = lane ? resolveEffectiveCompRegions(lane, track.clips) : [];
    if (compRegions.some((region) => regionsOverlap(region, clip))) {
        return { kind: 'unreadable' };
    }
    const { startBeat, endBeat } = resolveBounceSpan(track.clips, 'auto');
    const longestFileSeconds =
        readSecondsAtBeat({ beat: endBeat }) - readSecondsAtBeat({ beat: startBeat }) + AUTO_TAIL_SECONDS;
    if (longestFileSeconds > readLongestReadableBounceSeconds()) {
        return { kind: 'unreadable' };
    }
    return { kind: 'readable', trackId: track.id, clip };
}

function createBounceAction(projectId: string, offered: ReadableBounce): NotificationAction {
    const { trackId, clip } = offered;
    return {
        label: 'Bounce to new track',
        isValid: () => {
            const live = findReadableBounce(clip.id);
            return (
                getSettledProjectId() === projectId &&
                live.kind === 'readable' &&
                live.trackId === trackId &&
                live.clip.audioBufferId === clip.audioBufferId &&
                live.clip.startBeat === clip.startBeat &&
                live.clip.endBeat === clip.endBeat
            );
        },
        execute: async () => {
            let committed = false;
            await executeUserAppAction(
                { type: 'bounceToNewTrack', payload: { trackId } },
                {
                    onCommitted: () => {
                        committed = true;
                    },
                }
            );
            return committed;
        },
        staleMessage: 'The clip or project has changed, so this bounce is no longer offered.',
        refusedMessage: 'The track was not bounced.',
        successMessage: 'Bounced to a new track. Detect on the new clip.',
        failureMessage: 'The bounce did not finish.',
    };
}

/**
 * What to offer for a clip whose source is too long to detect: the bounce, unmuting the clip, raising
 * the track fader, or else the longest part the user can put on its own track and bounce.
 */
export function createTransientDetectionBounceOffer(
    clipId: string
):
    | { kind: 'offered'; action: NotificationAction }
    | { kind: 'muted' }
    | { kind: 'fader-zero' }
    | { kind: 'own-track'; longestPartSeconds: number } {
    const found = findReadableBounce(clipId);
    if (found.kind === 'muted' || found.kind === 'fader-zero') {
        return found;
    }
    const projectId = getSettledProjectId();
    if (projectId && found.kind === 'readable') {
        return { kind: 'offered', action: createBounceAction(projectId, found) };
    }
    return { kind: 'own-track', longestPartSeconds: readLongestReadableBounceSeconds() - AUTO_TAIL_SECONDS };
}
