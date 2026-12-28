import { type Track } from '#/modules/Arrangement/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    type AudioGraphCommand,
    type AudioGraphCreateBusStripCommand,
    type AudioGraphStripState,
} from '../../models/AudioGraphBackend';
import { getTrackStrip } from '../engineAccess/getTrackStrip';

import { isHostedPluginDevice } from './isHostedPluginDevice';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { type LiveGraphProgramme } from './projectLiveGraphProgramme';

function hasScheduledMaterial(programme: LiveGraphProgramme, trackId: string): boolean {
    return (
        programme.playbacksByStripId
            .get(trackId)
            ?.some((playback) => playback.durationSeconds > 0 && playback.gain > 0) === true
    );
}

function openMixerState(state: AudioGraphStripState): boolean {
    return !state.muted && !state.soloGated && state.gain > 0 && state.vcaMultiplier > 0;
}

type NoticeInput = {
    commands: readonly AudioGraphCommand[];
    stripTracks: readonly Track[];
    attachedInstanceIds: ReadonlySet<string>;
    programme: LiveGraphProgramme;
    vcaMultiplierByTrackId: ReadonlyMap<string, number>;
};

function openWebStrip(id: string, outputId?: string): boolean {
    const strip = getTrackStrip(id);
    return (
        !!strip &&
        (outputId === undefined || strip.outputId === outputId) &&
        !strip.muted &&
        !strip.soloGated &&
        !strip.directOutputMuted &&
        !strip.nativeCarried
    );
}

function activePluginNames(bus: AudioGraphCreateBusStripCommand, input: NoticeInput): string[] {
    const chain = nativeLiveGraphSession.nativeChainByStripId.get(bus.busId);
    if (!chain) {
        return [];
    }
    return bus.devices
        .filter(
            (device) =>
                isHostedPluginDevice(device) &&
                !device.bypassed &&
                device.externalInstanceId !== undefined &&
                input.attachedInstanceIds.has(device.externalInstanceId) &&
                chain.includes(device.id)
        )
        .map((device) => device.name);
}

function openProjectedTrack(input: NoticeInput, id: string): boolean {
    const track = input.commands.find((command) => command.kind === 'create-track-strip' && command.trackId === id);
    return (
        track?.kind === 'create-track-strip' &&
        openMixerState(track.state) &&
        (input.vcaMultiplierByTrackId.get(id) ?? 1) > 0 &&
        hasScheduledMaterial(input.programme, id)
    );
}

type OutputRoute = Extract<AudioGraphCommand, { kind: 'set-track-output' }>;

function feederLines(input: NoticeInput, route: OutputRoute, bus: Track, plugins: string[]): string[] {
    if (
        nativeLiveGraphSession.carriedStripIds.has(route.trackId) ||
        !hasScheduledMaterial(input.programme, route.trackId)
    ) {
        return [];
    }
    const source = input.stripTracks.find((track) => track.id === route.trackId);
    if (!source || !openProjectedTrack(input, route.trackId) || !openWebStrip(route.trackId, bus.id)) {
        return [];
    }
    return plugins.map(
        (plugin) =>
            `When clips on "${source.name}" play through Web Audio, they will miss "${plugin}" on "${bus.name}".`
    );
}

function busLines(input: NoticeInput, bus: AudioGraphCreateBusStripCommand, routes: readonly OutputRoute[]): string[] {
    if (!openMixerState(bus.state) || (input.vcaMultiplierByTrackId.get(bus.busId) ?? 1) <= 0) {
        return [];
    }
    const plugins = activePluginNames(bus, input);
    const feeders = routes.filter((route) => route.target.kind === 'bus' && route.target.busId === bus.busId);
    const carried = nativeLiveGraphSession.carriedStripIds;
    const hasNativeFeed = feeders.some(
        (route) => carried.has(route.trackId) && openProjectedTrack(input, route.trackId)
    );
    const hasWebFeed = feeders.some(
        (route) => !carried.has(route.trackId) && hasScheduledMaterial(input.programme, route.trackId)
    );
    if (plugins.length === 0 || !hasNativeFeed || !hasWebFeed) {
        return [];
    }
    const busTrack = input.stripTracks.find((track) => track.id === bus.busId);
    if (!busTrack || !openWebStrip(bus.busId)) {
        return [];
    }
    return feeders.flatMap((route) => feederLines(input, route, busTrack, plugins));
}

export function notifyPartialHostedBusProcessing(input: NoticeInput): void {
    const routes = input.commands.filter(
        (command) => command.kind === 'set-track-output' && command.target.kind === 'bus'
    );
    const lines = input.commands.flatMap((command) =>
        command.kind === 'create-bus-strip' ? busLines(input, command, routes) : []
    );
    if (lines.length === 0) {
        return;
    }
    const message = lines.join('\n');
    if (nativeLiveGraphSession.lastPartialHostedBusNotice === message) {
        return;
    }
    nativeLiveGraphSession.lastPartialHostedBusNotice = message;
    notifyUser(message, 'warning');
}
