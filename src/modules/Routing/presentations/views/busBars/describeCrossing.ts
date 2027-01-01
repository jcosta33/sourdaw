import { logger } from '#/infra/logger/appLogger';
import { commitTrackOutput } from '#/modules/Arrangement/useCases';
import { executeAppAction } from '#/modules/Command/useCases';
import { formatGainDb } from '#/utils/audioLevelLaw';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { type Send, type Track } from '../../../models/TrackViewTypes';

import { type RoutingLine, type RoutingSend } from './routingModel';

const MASTER_ID = 'master';
const OPEN_FOLDER_HINT = 'Open the folder to change its sends';

/** The action that connects a send, given the send the track already has to that bus, if any. */
export type BuildConnectSend = (
    sourceId: string,
    busId: string,
    send: Send | undefined
) => Parameters<typeof executeAppAction>[0];

/** What pressing a place on a line does; a crossing without `onPress` only reports. */
export type Crossing = {
    state: 'connect' | 'send' | 'output' | 'loop' | 'held';
    label: string;
    title: string;
    onPress?: () => void;
};

// A press previews nothing on the engine, so a refused commit has no live state to restore; it is only
// reported.
const commitSendEdit = (action: Parameters<typeof executeAppAction>[0]): void => {
    void (async () => {
        try {
            await executeAppAction(action);
        } catch (error) {
            logger.error(new Error(`Routing matrix send commit failed for action: ${action.type}`, { cause: error }));
        }
    })();
};

export function describeOutput(source: Track, target: { name: string }): Crossing {
    return {
        state: 'output',
        label: `${source.name} output routed to ${target.name}`,
        title: `Track output — routes to ${target.name} (change in the mixer I/O section)`,
    };
}

function formatSendLevel({ level, preFader }: { level: number; preFader: boolean }): string {
    const tap = preFader ? ' pre' : '';
    return `${formatGainDb(level)} dB${tap}`;
}

function describeHeldSend(send: RoutingSend | undefined): string {
    if (!send) {
        return OPEN_FOLDER_HINT;
    }
    if (send.agreement === 'differs') {
        const levels = send.members.map((member) => `${member.name} ${formatSendLevel(member)}`);
        return `Several levels: ${levels.join(', ')}. ${OPEN_FOLDER_HINT}`;
    }
    const preFader = send.members.some((member) => member.preFader);
    const sent = `Send ${formatSendLevel({ level: send.level, preFader })}`;
    if (send.agreement === 'some') {
        const senders = send.members.map((member) => member.name);
        return `${sent} from ${senders.join(', ')} only. ${OPEN_FOLDER_HINT}`;
    }
    return `${sent}. ${OPEN_FOLDER_HINT}`;
}

function describeRoutedToMaster(name: string): Crossing {
    return {
        state: 'output',
        label: `${name} output routed to Master`,
        title: 'Track output — already routed to Master',
    };
}

/** What a closed folder says where its column ends on Master. */
export function describeBundleMasterCrossing(line: RoutingLine): Crossing {
    if (line.splitOutputs.length === 0) {
        return describeRoutedToMaster(line.track.name);
    }
    const outputs = line.splitOutputs.map(({ name, destination }) => `${name} → ${destination}`);
    const title = `${line.track.name} has several outputs: ${outputs.join(', ')}`;
    return { state: 'output', label: title, title };
}

/** A closed folder's crossing: it reports what its tracks do on this bus and changes nothing. */
export function describeBundleCrossing({ line, bus }: { line: RoutingLine; bus: Track }): Crossing {
    const send = line.sends.get(bus.id);
    if (line.end.kind === 'bus' && line.end.id === bus.id) {
        const output = describeOutput(line.track, bus);
        if (!send) {
            return output;
        }
        const sent = describeHeldSend(send);
        return { ...output, label: `${output.label}. ${sent}`, title: `${output.title}. ${sent}` };
    }

    const title = describeHeldSend(send);
    return { state: 'held', label: `${line.track.name} → ${bus.name}: ${title}`, title };
}

function describeSend(source: Track, bus: Track, send: Send): Crossing {
    return {
        state: 'send',
        label: `Disconnect send ${source.name} → ${bus.name}`,
        title: `Send ${formatSendLevel(send)}, click to remove`,
        onPress: () => {
            commitSendEdit({
                type: 'removeSend',
                payload: {
                    trackId: source.id,
                    busId: bus.id,
                    expectedLevel: send.level,
                    expectedPreFader: send.preFader,
                },
            });
        },
    };
}

export function describeBusCrossing({
    source,
    bus,
    tracks,
    buildConnectSend,
}: {
    source: Track;
    bus: Track;
    tracks: readonly Track[];
    buildConnectSend: BuildConnectSend;
}): Crossing {
    // The output already lands on this bus, and a send here would stack a second signal path onto it.
    if (source.outputId === bus.id) {
        return describeOutput(source, bus);
    }

    const send = source.sends.find((state) => state.busId === bus.id);
    if (send && send.level > 0) {
        return describeSend(source, bus, send);
    }

    // `setSend` rejects a loop-closing edge, so an ordinary-looking crossing here would be a control that
    // silently does nothing. A loop closed through a sidechain is still refused and logged on press.
    if (wouldCreateRoutingCycle({ sourceId: source.id, targetId: bus.id, tracks })) {
        return {
            state: 'loop',
            label: `Cannot send ${source.name} → ${bus.name}: would create a feedback loop`,
            title: `${bus.name} already routes back to ${source.name} — a send here would feed the bus into itself`,
        };
    }

    return {
        state: 'connect',
        label: `Connect send ${source.name} → ${bus.name}`,
        title: `Send ${source.name} → ${bus.name}`,
        // A send at silence is still a send, so connecting it moves the existing one back up; only a bus
        // with no send gets a new one.
        onPress: () => {
            commitSendEdit(buildConnectSend(source.id, bus.id, send));
        },
    };
}

export function describeMasterCrossing(source: Track): Crossing {
    if (source.outputId === MASTER_ID) {
        return describeRoutedToMaster(source.name);
    }
    return {
        state: 'connect',
        label: `Route ${source.name} output to Master`,
        title: `Route ${source.name} output to Master`,
        onPress: () => {
            void commitTrackOutput({ trackId: source.id, outputId: MASTER_ID, expectedOutputId: source.outputId });
        },
    };
}
