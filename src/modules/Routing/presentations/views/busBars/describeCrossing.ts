import { logger } from '#/infra/logger/appLogger';
import { commitTrackOutput, compileSendLevelAction } from '#/modules/Arrangement/useCases';
import { executeAppAction } from '#/modules/Command/useCases';
import { formatGainDb } from '#/utils/audioLevelLaw';
import { wouldCreateRoutingCycle } from '#/utils/routingCycle';

import { type Send, type Track } from '../../../models/TrackViewTypes';

const MASTER_ID = 'master';

// There is no mixer send-creation default, so a crossing routes at full level and leaves level tuning
// to the mixer.
const NEW_SEND_LEVEL = 1;

/** What pressing a place on a line does; a crossing without `onPress` only reports. */
export type Crossing = {
    state: 'connect' | 'send' | 'output' | 'loop';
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

function describeSend(source: Track, bus: Track, send: Send): Crossing {
    const tap = send.preFader ? ' pre' : '';
    return {
        state: 'send',
        label: `Disconnect send ${source.name} → ${bus.name}`,
        title: `Send ${formatGainDb(send.level)} dB${tap}, click to remove`,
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
}: {
    source: Track;
    bus: Track;
    tracks: readonly Track[];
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
            commitSendEdit(compileSendLevelAction(source.id, bus.id, NEW_SEND_LEVEL, send));
        },
    };
}

export function describeMasterCrossing(source: Track): Crossing {
    if (source.outputId === MASTER_ID) {
        return {
            state: 'output',
            label: `${source.name} output routed to Master`,
            title: 'Track output — already routed to Master',
        };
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
