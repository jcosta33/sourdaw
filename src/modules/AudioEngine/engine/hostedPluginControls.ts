/**
 * Control half of a hosted native plugin: the parameter and bypass IPC a Web
 * Audio device node still owes its instance once the audio itself no longer
 * crosses back into Web Audio.
 *
 * Bypass sends are totally ordered — one outstanding at a time, later ones
 * queued behind it — because `set_plugin_bypass` waits on the engine mutex and
 * two concurrent sends can reach the graph in either order, leaving the native
 * side holding the older value. The newest requested value is the one that
 * lands last.
 *
 * A refused send is uncompensated in both directions. The Web Audio device is a
 * pass-through, so nothing is unrouted when bypass engages and nothing is put
 * back when it releases: whichever way the toggle went, a refusal leaves the
 * native instance on the value it already held while the rack shows the one the
 * engineer asked for. It is warned about once, and the next toggle re-sends.
 *
 * There is no re-assertion loop, unlike the audio relay this was lifted from.
 * That loop rode on the per-block audio round trip, and a hosted plugin has no
 * per-block round trip left to piggyback on; a standalone retry timer would be
 * a new mechanism rather than a preserved one.
 */

import { logger } from '#/infra/logger/appLogger';

import type { EngineDeviceCollaborators } from '../models/EngineDeviceCollaborators';

export type HostedPluginControls = {
    setParam: (paramId: number, value: number) => void;
    setBypass: (bypassed: boolean) => void;
    destroy: () => void;
};

/** Serializes only outstanding bypass sends for the same native instance. */
export function createHostedPluginBypassQueue(
    sendCommand: (input: { instanceId: string; bypassed: boolean }) => Promise<void>
): EngineDeviceCollaborators['sendHostedPluginBypass'] {
    const tails = new Map<string, Promise<void>>();
    return (input, active) => {
        const previous = tails.get(input.instanceId);
        const send = () => (active() ? sendCommand(input) : Promise.resolve());
        const result = previous ? previous.then(send) : send();
        const clearTail = () => {
            if (tails.get(input.instanceId) === tail) {
                tails.delete(input.instanceId);
            }
        };
        const tail = result.then(clearTail, clearTail);
        tails.set(input.instanceId, tail);
        return result;
    };
}

export function createHostedPluginControls(
    instanceId: string,
    collaborators: Pick<EngineDeviceCollaborators, 'setHostedPluginParameter' | 'sendHostedPluginBypass'>
): HostedPluginControls {
    let active = true;
    return {
        setParam(paramId: number, value: number) {
            if (!active) {
                return;
            }
            void collaborators.setHostedPluginParameter({ instanceId, paramId, value }).catch((error: unknown) => {
                logger.warn(`[WebAudioEngine] Native plugin parameter ${paramId} was refused: ${String(error)}`);
            });
        },
        setBypass(bypassed: boolean) {
            if (!active) {
                return;
            }
            void collaborators
                .sendHostedPluginBypass({ instanceId, bypassed }, () => active)
                .catch((error: unknown) => {
                    logger.warn(
                        `[WebAudioEngine] Native plugin bypass (${String(bypassed)}) was refused: ${String(error)}`
                    );
                });
        },
        destroy() {
            active = false;
        },
    };
}
