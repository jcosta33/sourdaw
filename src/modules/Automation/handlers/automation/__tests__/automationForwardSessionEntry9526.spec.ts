import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type AppAction, type HandlerDescribeResult, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { type ModulatorSnapshot } from '../../../events/automationAppActions';
import { createAutomationLane } from '../../../models/Automation';
import { type Modulator } from '../../../models/Modulator';
import { automationStore } from '../../../stores/automationStore';
import { modulationStore } from '../../../stores/modulationStore';
import { registerModulationDisplayTestDependencies } from '../../modulation/__tests__/registerModulationDisplayTestDependencies';
import { handleAddMapping } from '../../modulation/handleAddMapping';
import { handleRemoveMapping } from '../../modulation/handleRemoveMapping';
import { handleRemoveModulator } from '../../modulation/handleRemoveModulator';
import { handleUpdateModulator } from '../../modulation/handleUpdateModulator';
import { handleSetAutomationLaneEnabled } from '../handleSetAutomationLaneEnabled';

type PayloadOf<T extends AppAction['type']> = Extract<AppAction, { type: T }>['payload'];
type ActionOf<T extends AppAction['type']> = Extract<AppAction, { type: T }>;

const LANE_ID = 'lane-9526-a';
const MOD_ID = 'mod-9526-a';
const BASE_LANE = createAutomationLane('track-auto', 'gain', 'Gain');
const MAPPING = { targetTrackId: 'track-t', targetDeviceId: 'dev-t', targetParamId: 'cutoff', amount: 0.4 };

function toEntry(action: AppAction, described: HandlerDescribeResult): HandlerSessionActionEntry {
    const entry: HandlerSessionActionEntry = {
        action,
        inverseAction: described.inverseAction ?? null,
        redoAction: described.redoAction,
    };
    return entry;
}

function sessionEntry(
    action: AppAction,
    inverseAction: AppAction | null | undefined,
    redoAction?: AppAction
): HandlerSessionActionEntry {
    const entry: HandlerSessionActionEntry = { action, inverseAction: inverseAction ?? null, redoAction };
    return entry;
}

function makeModulator(kind: Modulator['kind'] = 'lfo'): Modulator {
    const base = {
        id: MOD_ID,
        name: 'Wobble',
        trackId: 'track-t',
        enabled: true,
        mappings: [structuredClone(MAPPING)],
    };
    if (kind === 'step') {
        return { ...base, kind, config: { kind: 'step', steps: [0, 1, 0.5], rate: 2, smooth: 0.2 } };
    }
    if (kind === 'envelope') {
        return {
            ...base,
            kind,
            config: { kind: 'envelope', attack: 10, decay: 20, sustain: 0.5, release: 30, triggerMode: 'midi' },
        };
    }
    return {
        ...base,
        kind: 'lfo',
        config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 0.5 },
    };
}

function modulatorData(): Omit<ModulatorSnapshot, 'id'> {
    const { id: _id, ...data } = makeModulator();
    return data;
}

beforeEach(() => {
    registerModulationDisplayTestDependencies();
    automationStore.set({ lanes: [{ ...BASE_LANE, id: LANE_ID, enabled: false }] });
    modulationStore.set({ modulators: [makeModulator()] });
});

afterEach(() => {
    automationStore.set({ lanes: [] });
    modulationStore.set({ modulators: [] });
});

describe('setAutomationLaneEnabled validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleSetAutomationLaneEnabled.validateSessionEntry?.(entry);
    const forward: ActionOf<'setAutomationLaneEnabled'> = {
        type: 'setAutomationLaneEnabled',
        payload: { laneId: LANE_ID, enabled: true },
    };
    const main = sessionEntry(
        forward,
        { type: 'setAutomationLaneEnabled', payload: { laneId: LANE_ID, enabled: false, expectedEnabled: true } },
        { type: 'setAutomationLaneEnabled', payload: { laneId: LANE_ID, enabled: true, expectedEnabled: false } }
    );

    it('is defined and accepts genuine write, guarded-forward, and no-op/null branches', () => {
        expect(handleSetAutomationLaneEnabled.validateSessionEntry).toBeDefined();
        expect(validate(toEntry(forward, handleSetAutomationLaneEnabled.describe(forward)))).toBe(true);
        const guarded: ActionOf<'setAutomationLaneEnabled'> = {
            type: 'setAutomationLaneEnabled',
            payload: { laneId: LANE_ID, enabled: true, expectedEnabled: false },
        };
        expect(validate(toEntry(guarded, handleSetAutomationLaneEnabled.describe(guarded)))).toBe(true);
        const noop: ActionOf<'setAutomationLaneEnabled'> = {
            type: 'setAutomationLaneEnabled',
            payload: { laneId: LANE_ID, enabled: false },
        };
        expect(validate(toEntry(noop, handleSetAutomationLaneEnabled.describe(noop)))).toBe(true);
        const missing: ActionOf<'setAutomationLaneEnabled'> = {
            type: 'setAutomationLaneEnabled',
            payload: { laneId: 'lane-missing', enabled: true },
        };
        expect(validate(toEntry(missing, handleSetAutomationLaneEnabled.describe(missing)))).toBe(true);
        const literalNull: HandlerSessionActionEntry = { action: noop, inverseAction: null };
        expect(validate(literalNull)).toBe(true);
    });

    it('rejects wrong types, cross-lane ids, missing or mismatched guards, and redo mistakes', () => {
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(
                main.action,
                { type: 'muteTrack', payload: { trackId: 't', muted: true, expectedMuted: false } },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'muteTrack',
                payload: { trackId: 't', muted: true, expectedMuted: false },
            }),
            sessionEntry(
                main.action,
                {
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId: 'lane-b', enabled: false, expectedEnabled: true },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'setAutomationLaneEnabled',
                payload: { laneId: 'lane-b', enabled: true, expectedEnabled: false },
            }),
            sessionEntry(
                main.action,
                { type: 'setAutomationLaneEnabled', payload: { laneId: LANE_ID, enabled: false } },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId: LANE_ID, enabled: false, expectedEnabled: false },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'setAutomationLaneEnabled',
                payload: { laneId: LANE_ID, enabled: false, expectedEnabled: false },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'setAutomationLaneEnabled',
                payload: { laneId: LANE_ID, enabled: true, expectedEnabled: true },
            }),
            sessionEntry(
                main.action,
                {
                    type: 'setAutomationLaneEnabled',
                    payload: { laneId: LANE_ID, enabled: true, expectedEnabled: true },
                },
                main.redoAction
            ),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

function addMappingAction(overrides: Partial<PayloadOf<'addMapping'>> = {}): ActionOf<'addMapping'> {
    return {
        type: 'addMapping',
        payload: { modulatorId: MOD_ID, mapping: { ...MAPPING, amount: 0.75 }, ...overrides },
    };
}

describe('addMapping validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleAddMapping.validateSessionEntry?.(entry);
    const forward = addMappingAction();
    const snapshot = structuredClone(forward.payload.mapping);
    const target = {
        targetTrackId: snapshot.targetTrackId,
        targetDeviceId: snapshot.targetDeviceId,
        targetParamId: snapshot.targetParamId,
    };
    const main = sessionEntry(
        forward,
        { type: 'removeMapping', payload: { modulatorId: MOD_ID, target, expectedMapping: snapshot } },
        { type: 'addMapping', payload: { modulatorId: MOD_ID, mapping: snapshot, expectedAbsent: true } }
    );

    it('is defined and accepts genuine main, guarded-forward, and no-op null branches', () => {
        expect(handleAddMapping.validateSessionEntry).toBeDefined();
        expect(validate(toEntry(forward, handleAddMapping.describe(forward)))).toBe(true);
        const guarded = addMappingAction({ expectedAbsent: true });
        expect(validate(toEntry(guarded, handleAddMapping.describe(guarded)))).toBe(true);
        modulationStore.set({ modulators: [{ ...makeModulator(), mappings: [snapshot] }] });
        expect(validate(toEntry(forward, handleAddMapping.describe(forward)))).toBe(true);
        const missingMod = addMappingAction({ modulatorId: 'mod-missing' });
        expect(validate(toEntry(missingMod, handleAddMapping.describe(missingMod)))).toBe(true);
    });

    it('rejects wrong leg types, cross-modulator/target ids, snapshot mismatches, and redo guard mistakes', () => {
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, { type: 'addMapping', payload: forward.payload }, main.redoAction),
            sessionEntry(main.action, main.inverseAction, {
                type: 'removeMapping',
                payload: { modulatorId: MOD_ID, target },
            }),
            sessionEntry(
                main.action,
                { type: 'removeMapping', payload: { modulatorId: 'mod-other', target, expectedMapping: snapshot } },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'removeMapping',
                    payload: {
                        modulatorId: MOD_ID,
                        target: { ...target, targetParamId: 'pan' },
                        expectedMapping: snapshot,
                    },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                { type: 'removeMapping', payload: { modulatorId: MOD_ID, target } },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'removeMapping',
                    payload: { modulatorId: MOD_ID, target, expectedMapping: { ...snapshot, amount: 0.1 } },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'addMapping',
                payload: { modulatorId: MOD_ID, mapping: { ...snapshot, amount: 0.2 }, expectedAbsent: true },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'addMapping',
                payload: { modulatorId: MOD_ID, mapping: snapshot, expectedAbsent: false },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'addMapping',
                payload: { modulatorId: MOD_ID, mapping: snapshot },
            }),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

describe('removeMapping validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleRemoveMapping.validateSessionEntry?.(entry);
    const target = {
        targetTrackId: MAPPING.targetTrackId,
        targetDeviceId: MAPPING.targetDeviceId,
        targetParamId: MAPPING.targetParamId,
    };
    const forward: ActionOf<'removeMapping'> = { type: 'removeMapping', payload: { modulatorId: MOD_ID, target } };
    const prev = { ...MAPPING, amount: 0.4 };
    const main = sessionEntry(
        forward,
        { type: 'addMapping', payload: { modulatorId: MOD_ID, mapping: prev, expectedAbsent: true } },
        { type: 'removeMapping', payload: { modulatorId: MOD_ID, target, expectedMapping: prev } }
    );

    beforeEach(() => {
        modulationStore.set({ modulators: [{ ...makeModulator(), mappings: [prev] }] });
    });

    it('is defined and accepts genuine main, guarded-forward, and missing-mapping null branches', () => {
        expect(handleRemoveMapping.validateSessionEntry).toBeDefined();
        expect(validate(toEntry(forward, handleRemoveMapping.describe(forward)))).toBe(true);
        const guarded: ActionOf<'removeMapping'> = {
            ...forward,
            payload: { ...forward.payload, expectedMapping: prev },
        };
        expect(validate(toEntry(guarded, handleRemoveMapping.describe(guarded)))).toBe(true);
        modulationStore.set({ modulators: [makeModulator()] });
        expect(validate(toEntry(forward, handleRemoveMapping.describe(forward)))).toBe(true);
    });

    it('rejects wrong leg types, modulator/target drift, broken inverse snapshot or expectedAbsent, and redo mistakes', () => {
        const otherTarget = { ...target, targetParamId: 'resonance' };
        const otherMapping = { ...prev, targetParamId: 'resonance' };
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, main.redoAction, main.redoAction),
            sessionEntry(main.action, main.inverseAction, forward),
            sessionEntry(
                main.action,
                { type: 'addMapping', payload: { modulatorId: 'mod-other', mapping: prev, expectedAbsent: true } },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'removeMapping',
                payload: { modulatorId: MOD_ID, target: otherTarget, expectedMapping: prev },
            }),
            sessionEntry(
                main.action,
                {
                    type: 'addMapping',
                    payload: { modulatorId: MOD_ID, mapping: { ...prev, amount: 0.9 }, expectedAbsent: true },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                { type: 'addMapping', payload: { modulatorId: MOD_ID, mapping: otherMapping, expectedAbsent: true } },
                { type: 'removeMapping', payload: { modulatorId: MOD_ID, target, expectedMapping: otherMapping } }
            ),
            sessionEntry(
                main.action,
                { type: 'addMapping', payload: { modulatorId: MOD_ID, mapping: prev, expectedAbsent: false } },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                { type: 'addMapping', payload: { modulatorId: MOD_ID, mapping: prev } },
                main.redoAction
            ),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

describe('removeModulator validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleRemoveModulator.validateSessionEntry?.(entry);
    const forward: ActionOf<'removeModulator'> = { type: 'removeModulator', payload: { modulatorId: MOD_ID } };
    const data = modulatorData();
    const main = sessionEntry(
        forward,
        { type: 'addModulator', payload: { modulator: data, modulatorId: MOD_ID } },
        { type: 'removeModulator', payload: { modulatorId: MOD_ID, expectedModulator: { id: MOD_ID, ...data } } }
    );

    it('is defined and accepts genuine lfo, step, envelope, guarded-forward, and missing null branches', () => {
        expect(handleRemoveModulator.validateSessionEntry).toBeDefined();
        const kinds: Array<Modulator['kind']> = ['lfo', 'step', 'envelope'];
        for (const kind of kinds) {
            modulationStore.set({ modulators: [makeModulator(kind)] });
            expect(validate(toEntry(forward, handleRemoveModulator.describe(forward)))).toBe(true);
        }
        modulationStore.set({ modulators: [makeModulator()] });
        const guarded: ActionOf<'removeModulator'> = {
            type: 'removeModulator',
            payload: { modulatorId: MOD_ID, expectedModulator: { id: MOD_ID, ...data } },
        };
        expect(validate(toEntry(guarded, handleRemoveModulator.describe(guarded)))).toBe(true);
        const missing: ActionOf<'removeModulator'> = {
            type: 'removeModulator',
            payload: { modulatorId: 'mod-missing' },
        };
        expect(validate(toEntry(missing, handleRemoveModulator.describe(missing)))).toBe(true);
    });

    it('rejects cross-modulator ids, modulator field drift, missing expectedModulator, and redo mistakes', () => {
        const expected = { id: MOD_ID, ...data };
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, { type: 'removeModulator', payload: { modulatorId: MOD_ID } }, main.redoAction),
            sessionEntry(main.action, main.inverseAction, {
                type: 'addModulator',
                payload: { modulator: data, modulatorId: MOD_ID },
            }),
            sessionEntry(
                main.action,
                { type: 'addModulator', payload: { modulator: data, modulatorId: 'mod-other' } },
                main.redoAction
            ),
            sessionEntry(main.action, { type: 'addModulator', payload: { modulator: data } }, main.redoAction),
            sessionEntry(
                main.action,
                { type: 'addModulator', payload: { modulator: { ...data, name: 'Forged' }, modulatorId: MOD_ID } },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'removeModulator',
                payload: { modulatorId: MOD_ID },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'removeModulator',
                payload: { modulatorId: MOD_ID, expectedModulator: { ...expected, enabled: false } },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'removeModulator',
                payload: { modulatorId: 'mod-other', expectedModulator: { ...expected, id: 'mod-other' } },
            }),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});

describe('updateModulator validateSessionEntry (#9526)', () => {
    const validate = (entry: HandlerSessionActionEntry): boolean | undefined =>
        handleUpdateModulator.validateSessionEntry?.(entry);
    const forward: ActionOf<'updateModulator'> = {
        type: 'updateModulator',
        payload: { modulatorId: MOD_ID, patch: { name: 'New Name', enabled: false } },
    };
    const main = sessionEntry(
        forward,
        {
            type: 'updateModulator',
            payload: {
                modulatorId: MOD_ID,
                patch: { name: 'Wobble', enabled: true },
                expectedPatch: { name: 'New Name', enabled: false },
            },
        },
        {
            type: 'updateModulator',
            payload: {
                modulatorId: MOD_ID,
                patch: { name: 'New Name', enabled: false },
                expectedPatch: { name: 'Wobble', enabled: true },
            },
        }
    );

    it('is defined and accepts genuine full, partial, trackId-only, empty, and missing null patches', () => {
        expect(handleUpdateModulator.validateSessionEntry).toBeDefined();
        const patches: ActionOf<'updateModulator'>[] = [
            forward,
            {
                type: 'updateModulator',
                payload: { modulatorId: MOD_ID, patch: { trackId: 'track-z' }, expectedPatch: { name: 'Wobble' } },
            },
            { type: 'updateModulator', payload: { modulatorId: MOD_ID, patch: {} } },
            { type: 'updateModulator', payload: { modulatorId: MOD_ID, patch: { name: undefined, enabled: false } } },
        ];
        for (const action of patches) {
            expect(validate(toEntry(action, handleUpdateModulator.describe(action)))).toBe(true);
        }
        const missing: ActionOf<'updateModulator'> = {
            type: 'updateModulator',
            payload: { modulatorId: 'mod-missing', patch: { name: 'X' } },
        };
        expect(validate(toEntry(missing, handleUpdateModulator.describe(missing)))).toBe(true);
    });

    it('rejects patch value/key mismatches, missing guards, cross-modulator ids, and wrong leg types', () => {
        const forgeries: HandlerSessionActionEntry[] = [
            sessionEntry(main.action, null, main.redoAction),
            sessionEntry(main.action, main.inverseAction),
            sessionEntry(main.action, main.redoAction, main.redoAction),
            sessionEntry(main.action, main.inverseAction, {
                type: 'updateModulator',
                payload: { modulatorId: MOD_ID, patch: { name: 'New Name', enabled: false } },
            }),
            sessionEntry(
                main.action,
                {
                    type: 'updateModulator',
                    payload: {
                        modulatorId: MOD_ID,
                        patch: { name: 'Other', enabled: true },
                        expectedPatch: { name: 'New Name', enabled: false },
                    },
                },
                main.redoAction
            ),
            sessionEntry(main.action, main.inverseAction, {
                type: 'updateModulator',
                payload: {
                    modulatorId: MOD_ID,
                    patch: { name: 'Other', enabled: false },
                    expectedPatch: { name: 'Wobble', enabled: true },
                },
            }),
            sessionEntry(main.action, main.inverseAction, {
                type: 'updateModulator',
                payload: {
                    modulatorId: MOD_ID,
                    patch: { name: 'New Name', enabled: false },
                    expectedPatch: { name: 'Other', enabled: true },
                },
            }),
            sessionEntry(
                main.action,
                {
                    type: 'updateModulator',
                    payload: {
                        modulatorId: MOD_ID,
                        patch: { name: 'Wobble', enabled: true, trackId: 'track-t' },
                        expectedPatch: { name: 'New Name', enabled: false },
                    },
                },
                main.redoAction
            ),
            sessionEntry(
                main.action,
                {
                    type: 'updateModulator',
                    payload: {
                        modulatorId: 'mod-other',
                        patch: { name: 'Wobble', enabled: true },
                        expectedPatch: { name: 'New Name', enabled: false },
                    },
                },
                main.redoAction
            ),
        ];
        for (const entry of forgeries) {
            expect(validate(entry)).toBe(false);
        }
    });
});
