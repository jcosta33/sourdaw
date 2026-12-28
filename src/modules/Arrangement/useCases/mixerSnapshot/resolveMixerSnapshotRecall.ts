import { type AppAction } from '#/utils/handlerContract';

import { type MixerChannelSnapshot } from '../../models/MixerSnapshotTypes';
import { getTrackState } from '../../repositories/track/getTrackState';

import { captureMixerChannel } from './captureMixerChannel';
import { getMixerSnapshots } from './operations/getMixerSnapshots';

type ApplyMixerSnapshot = Extract<AppAction, { type: 'applyMixerSnapshot' }>;

type Recall =
    | { kind: 'no-write' }
    | { kind: 'conflict' }
    | { kind: 'write'; expected: MixerChannelSnapshot[]; replacement: MixerChannelSnapshot[] };

function sameChannel(left: MixerChannelSnapshot, right: MixerChannelSnapshot): boolean {
    return (
        left.trackId === right.trackId &&
        left.gain === right.gain &&
        left.pan === right.pan &&
        left.muted === right.muted &&
        left.soloed === right.soloed
    );
}

function hasValidChannels(channels: MixerChannelSnapshot[]): boolean {
    return (
        channels.length > 0 &&
        new Set(channels.map(({ trackId }) => trackId)).size === channels.length &&
        channels.every(
            ({ trackId, gain, pan, muted, soloed }) =>
                typeof trackId === 'string' &&
                trackId.length > 0 &&
                Number.isFinite(gain) &&
                Number.isFinite(pan) &&
                typeof muted === 'boolean' &&
                typeof soloed === 'boolean'
        )
    );
}

export function resolveMixerSnapshotRecall({ payload }: ApplyMixerSnapshot): Recall {
    const tracks = getTrackState()?.tracks ?? [];
    if (payload.kind === 'replay') {
        const { expected, replacement } = payload;
        if (!hasValidChannels(expected) || !hasValidChannels(replacement) || expected.length !== replacement.length) {
            return { kind: 'conflict' };
        }

        const current = new Map(tracks.map((track) => [track.id, captureMixerChannel(track)]));
        const expectedIds = new Set(expected.map(({ trackId }) => trackId));
        if (replacement.some(({ trackId }) => !expectedIds.has(trackId))) {
            return { kind: 'conflict' };
        }

        const matchesCurrent = (channel: MixerChannelSnapshot) => {
            const actual = current.get(channel.trackId);
            return actual !== undefined && sameChannel(actual, channel);
        };
        if (replacement.every(matchesCurrent)) {
            return { kind: 'no-write' };
        }
        if (!expected.every(matchesCurrent)) {
            return { kind: 'conflict' };
        }
        return { kind: 'write', expected, replacement };
    }

    const snapshot = getMixerSnapshots().find(({ id }) => id === payload.snapshotId);
    if (!snapshot) {
        return { kind: 'no-write' };
    }

    const saved = new Map(snapshot.channels.map((channel) => [channel.trackId, channel]));
    const expected: MixerChannelSnapshot[] = [];
    const replacement: MixerChannelSnapshot[] = [];
    for (const track of tracks) {
        const channel = saved.get(track.id);
        if (!channel) {
            continue;
        }

        const current = captureMixerChannel(track);
        if (!sameChannel(current, channel)) {
            expected.push(current);
            replacement.push(channel);
        }
    }

    if (replacement.length === 0) {
        return { kind: 'no-write' };
    }
    return { kind: 'write', expected, replacement };
}
