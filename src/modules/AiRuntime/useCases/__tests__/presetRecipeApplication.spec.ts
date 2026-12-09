import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    getFactoryPresets,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { RECIPE_EXPANSION_MAX_COMMANDS } from '../../models/RecipeExpansionLimits';
import { type RetainedCommand } from '../../models/RetainedCompilation';
import { expandMixRecipe } from '../expandMixRecipe';
import { getProjectContext } from '../getProjectContext';

registerDeviceEnginePorts();

const EXPANDED_TRACK = 'expanded-track';
const STATED_TRACK = 'stated-track';

function readString(value: unknown, field: string): string {
    if (typeof value !== 'string') {
        throw new TypeError(`expanded command field ${field} is not a string`);
    }
    return value;
}

function readNumber(value: unknown, field: string): number {
    if (typeof value !== 'number') {
        throw new TypeError(`expanded command field ${field} is not a number`);
    }
    return value;
}

type DeviceAction = Parameters<typeof executeAppAction>[0];

/**
 * Commits one action to the project. This spec reads project truth only, and the test environment has
 * no audio graph to realize a strip in, so an action that committed with its runtime effect pending
 * counts as applied, as the owner's own add-device door treats it.
 */
async function commit(action: DeviceAction): Promise<void> {
    try {
        await executeAppAction(action);
    } catch (error) {
        if (!isAppActionCommittedError(error)) {
            throw error;
        }
    }
}

/** A `$binding` reference names the device the bound `addDevice` minted; anything else is a device id. */
function resolveDeviceId(reference: string, minted: ReadonlyMap<string, string>): string {
    if (!reference.startsWith('$')) {
        return reference;
    }
    const deviceId = minted.get(reference.slice(1));
    if (deviceId === undefined) {
        throw new Error(`no addDevice minted ${reference}`);
    }
    return deviceId;
}

/** Runs an expansion's commands through the registered handlers, in order, as a batch would. */
async function applyExpansion(commands: readonly RetainedCommand[]): Promise<void> {
    const minted = new Map<string, string>();
    for (const command of commands) {
        if (command.operation === 'addDevice') {
            const deviceId = `expanded-device-${String(minted.size)}`;
            const after = command.arguments.afterDeviceId;
            const placement = {
                trackId: readString(command.arguments.trackId, 'trackId'),
                deviceType: readString(command.arguments.deviceType, 'deviceType'),
                deviceId,
            };
            if (after === undefined) {
                await commit({ type: 'addDevice', payload: placement });
            } else {
                const afterDeviceId = resolveDeviceId(readString(after, 'after'), minted);
                await commit({ type: 'addDevice', payload: { ...placement, afterDeviceId } });
            }
            minted.set(readString(command.binding, 'binding'), deviceId);
            continue;
        }
        await commit({
            type: 'setDeviceParameter',
            payload: {
                deviceId: resolveDeviceId(readString(command.arguments.deviceId, 'deviceId'), minted),
                paramId: readString(command.arguments.paramId, 'paramId'),
                value: readNumber(command.arguments.value, 'value'),
            },
        });
    }
}

/** Adds every device of the preset and writes every value it states, leaving none out. */
async function applyEveryStatedValue(presetId: string): Promise<void> {
    const preset = getFactoryPresets().find((candidate) => candidate.id === presetId);
    if (preset === undefined) {
        throw new Error(`factory preset ${presetId} is not in the library`);
    }
    for (const [index, device] of preset.devices.entries()) {
        const deviceId = `stated-device-${String(index)}`;
        const placement = { trackId: STATED_TRACK, deviceType: device.type, deviceId };
        await commit({
            type: 'addDevice',
            payload: index === 0 ? placement : { ...placement, afterDeviceId: `stated-device-${String(index - 1)}` },
        });
        for (const [paramId, value] of Object.entries(device.parameterValues)) {
            await commit({ type: 'setDeviceParameter', payload: { deviceId, paramId, value } });
        }
    }
}

function chainOn(trackId: string) {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    return (track?.devices ?? []).map((device) => ({ type: device.type, parameterValues: device.parameterValues }));
}

beforeEach(() => {
    fillActionDispatchRegisteredPorts();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Preset recipe application');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    setArrangementEventBus({ emit: () => Promise.resolve() });
});

afterEach(() => {
    clearHandlerRegistry();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
});

describe('a preset recipe applied through its expansion', () => {
    // Red when a left-out write was not already held by the added device, so the chains differ. The
    // high-cut EQ states values a new EQ already holds, so its expansion leaves writes out. Every
    // value the drum-bus compressor states differs from a new compressor's, its Auto Makeup switch
    // included, so nothing is left out and the switch's write must land.
    it.each([
        ['fx-eq-high-cut', 'preset:fx-eq-high-cut:dark', 'audio', null, true],
        ['fx-comp-drum-bus', 'preset:fx-comp-drum-bus:glued', 'bus', 'bus', false],
    ] as const)(
        '%s leaves its chain exactly as writing every stated value does',
        async (presetId, recipeId, kind, role, leavesWritesOut) => {
            trackStore.set({
                tracks: [
                    createTrack({ id: EXPANDED_TRACK, name: 'Expanded', kind }),
                    createTrack({ id: STATED_TRACK, name: 'Stated', kind }),
                ],
                selectedTrackId: null,
                ghostClips: [],
            });

            const expansion = expandMixRecipe(
                { recipeId, targetId: EXPANDED_TRACK, role, values: [] },
                getProjectContext(),
                1
            );
            if (expansion.status !== 'expanded') {
                throw new Error(`expansion refused: ${expansion.reason}`);
            }
            const statedWrites = expansion.values.length;
            const emittedWrites = expansion.commands.filter(
                (command) => command.operation === 'setDeviceParameter'
            ).length;

            await applyExpansion(expansion.commands);
            await applyEveryStatedValue(presetId);

            expect(emittedWrites).toBeLessThanOrEqual(statedWrites);
            expect(emittedWrites < statedWrites).toBe(leavesWritesOut);
            expect(chainOn(EXPANDED_TRACK)).toEqual(chainOn(STATED_TRACK));
            expect(chainOn(EXPANDED_TRACK).length).toBeGreaterThan(0);
        }
    );

    it('refuses to expand Master Bus Polish, whose chain needs more commands than the ceiling', () => {
        trackStore.set({
            tracks: [createTrack({ id: EXPANDED_TRACK, name: 'Expanded', kind: 'bus' })],
            selectedTrackId: null,
            ghostClips: [],
        });

        const expansion = expandMixRecipe(
            { recipeId: 'preset:fx-chain-master-bus:glued', targetId: EXPANDED_TRACK, role: 'bus', values: [] },
            getProjectContext(),
            1
        );

        expect(expansion.status).not.toBe('expanded');
        expect(expansion.status === 'expanded' ? null : expansion.reason).toContain(
            `above the ${String(RECIPE_EXPANSION_MAX_COMMANDS)}`
        );
    });
});
