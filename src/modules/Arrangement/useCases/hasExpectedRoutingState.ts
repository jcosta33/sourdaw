import { type AppAction } from '#/utils/handlerContract';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];
type RoutingPatch = RestoreTrackPayload['routingPatches'][number];

export type RoutingState = RoutingPatch['expected'];

export function hasExpectedRoutingState(current: RoutingState, expected: RoutingState): boolean {
    if (current.outputId !== expected.outputId || current.sends.length !== expected.sends.length) {
        return false;
    }
    // Pre-MIDI-routing patches omitted this field; such a patch constrains only
    // outputId and sends and leaves whatever MIDI route the track already had.
    if (
        Object.hasOwn(expected, 'midiOutputTrackId') &&
        (current.midiOutputTrackId ?? null) !== (expected.midiOutputTrackId ?? null)
    ) {
        return false;
    }
    const expectedBusIds = new Set(expected.sends.map((send) => send.busId));
    if (expectedBusIds.size !== expected.sends.length) {
        return false;
    }
    const currentByBus = new Map(current.sends.map((send) => [send.busId, send]));
    if (currentByBus.size !== current.sends.length) {
        return false;
    }
    return expected.sends.every((expectedSend) => {
        const send = currentByBus.get(expectedSend.busId);
        return send !== undefined && send.level === expectedSend.level && send.preFader === expectedSend.preFader;
    });
}
