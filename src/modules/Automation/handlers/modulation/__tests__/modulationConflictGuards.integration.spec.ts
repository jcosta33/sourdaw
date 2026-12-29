import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { type Modulator } from '../../../models/Modulator';
import { modulationStore } from '../../../stores/modulationStore';
import { getAutomationHandlers } from '../../../useCases/getAutomationHandlers';
import {
    mappingsMatch,
    modulatorMatchesExpectedPatch,
    modulatorsMatch,
    projectModulatorState,
    sameMappingTarget,
} from '../modulationConflictGuards';

import { registerModulationDisplayTestDependencies } from './registerModulationDisplayTestDependencies';

const TRACK_ID = 'track-mod';
const MOD_ID = 'mod-lfo-1';

const BASE_MODULATOR: Modulator = {
    id: MOD_ID,
    name: 'Filter LFO',
    trackId: TRACK_ID,
    kind: 'lfo',
    config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 0.5 },
    mappings: [{ targetTrackId: TRACK_ID, targetDeviceId: 'dev-1', targetParamId: 'cutoff', amount: 0.35 }],
    enabled: true,
};

function mutateModulator(updater: (modulator: Modulator) => Modulator): void {
    const state = modulationStore.value;
    if (!state) {
        throw new Error('Expected seeded modulation store');
    }
    modulationStore.set({
        modulators: state.modulators.map((modulator) => (modulator.id === MOD_ID ? updater(modulator) : modulator)),
    });
}

describe('Modulation conflict guards and untrusted payload safety (#8414 Slice 2b)', () => {
    let document: Record<string, unknown>;

    beforeEach(() => {
        registerModulationDisplayTestDependencies();
        fillActionDispatchRegisteredPorts();
        setNotificationEventBus(
            createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
        );
        document = {};
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(document);
            },
        });
        clearHandlerRegistry();
        registerHandlerMap(getAutomationHandlers());
        clearUndoHistory();
        modulationStore.set({ modulators: [structuredClone(BASE_MODULATOR)] });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        modulationStore.set({ modulators: [] });
        configureAutomergeStoragePort(null);
    });

    it('guards add/remove/update/mapping handlers while preserving orthogonal updateModulator undo', async () => {
        const handlers = getAutomationHandlers();
        const duplicateAdd: Extract<AppAction, { type: 'addModulator' }> = {
            type: 'addModulator',
            payload: {
                modulatorId: MOD_ID,
                modulator: {
                    name: 'Duplicate',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: BASE_MODULATOR.config,
                    mappings: [],
                    enabled: true,
                },
            },
        };
        expect(await handlers.addModulator.execute(duplicateAdd)).toEqual({ status: 'conflict' });

        await executeAppAction({
            type: 'updateModulator',
            payload: { modulatorId: MOD_ID, patch: { name: 'Warm LFO' } },
        });
        expect(modulationStore.value?.modulators[0]?.name).toBe('Warm LFO');

        mutateModulator((modulator) => ({ ...modulator, enabled: false }));
        await undo();
        expect(modulationStore.value?.modulators[0]?.name).toBe('Filter LFO');
        expect(modulationStore.value?.modulators[0]?.enabled).toBe(false);

        await redo();
        expect(modulationStore.value?.modulators[0]?.name).toBe('Warm LFO');
        expect(modulationStore.value?.modulators[0]?.enabled).toBe(false);

        expect(
            await handlers.removeModulator.execute({
                type: 'removeModulator',
                payload: { modulatorId: MOD_ID, expectedModulator: BASE_MODULATOR },
            })
        ).toEqual({ status: 'conflict' });

        expect(
            await handlers.addMapping.execute({
                type: 'addMapping',
                payload: { modulatorId: MOD_ID, mapping: BASE_MODULATOR.mappings[0]!, expectedAbsent: true },
            })
        ).toEqual({ status: 'conflict' });

        expect(
            await handlers.removeMapping.execute({
                type: 'removeMapping',
                payload: {
                    modulatorId: MOD_ID,
                    target: { targetTrackId: TRACK_ID, targetDeviceId: 'dev-1', targetParamId: 'cutoff' },
                    expectedMapping: { ...BASE_MODULATOR.mappings[0]!, amount: 0.99 },
                },
            })
        ).toEqual({ status: 'conflict' });
    });

    it('ignores a duplicate addModulator in batch-prefix projection so existing state stays intact', () => {
        const dupAdd: AppAction = {
            type: 'addModulator',
            payload: {
                modulatorId: MOD_ID,
                modulator: {
                    name: 'Overwriter',
                    trackId: 'other-track',
                    kind: 'lfo',
                    config: BASE_MODULATOR.config,
                    mappings: [],
                    enabled: false,
                },
            },
        };
        const projected = projectModulatorState(MOD_ID, { actions: [dupAdd], actionIndex: 1 });
        expect(projected?.name).toBe('Filter LFO');
        expect(projected?.trackId).toBe(TRACK_ID);
    });

    it('fails closed on null, non-object, and non-array untrusted snapshots without throwing', () => {
        const badValue: unknown = null;
        const badArray: unknown = 'not-an-array';
        const mapping = BASE_MODULATOR.mappings[0]!;

        expect(sameMappingTarget(badValue, mapping)).toBe(false);
        expect(mappingsMatch(mapping, badValue)).toBe(false);
        expect(modulatorsMatch(BASE_MODULATOR, badValue)).toBe(false);
        expect(modulatorsMatch(BASE_MODULATOR, { ...BASE_MODULATOR, mappings: badArray })).toBe(false);
        expect(modulatorsMatch(BASE_MODULATOR, { ...BASE_MODULATOR, config: badValue })).toBe(false);
        expect(modulatorMatchesExpectedPatch(BASE_MODULATOR, badValue)).toBe(false);

        const stepMod: Modulator = {
            id: 'mod-step',
            name: 'Step',
            trackId: TRACK_ID,
            kind: 'step',
            config: { kind: 'step', steps: [0, 1], rate: 1, smooth: 0 },
            mappings: [],
            enabled: true,
        };
        expect(
            modulatorsMatch(stepMod, {
                ...stepMod,
                config: { kind: 'step', steps: badArray, rate: 1, smooth: 0 },
            })
        ).toBe(false);

        const handlers = getAutomationHandlers();
        const checkReapply = (fn: ((action: never) => boolean) | undefined, action: unknown): boolean | undefined =>
            (fn as ((candidate: unknown) => boolean) | undefined)?.(action);
        expect(
            checkReapply(handlers.removeModulator.canReapplyAfterDivergence, {
                type: 'removeModulator',
                payload: { modulatorId: MOD_ID, expectedModulator: null },
            })
        ).toBe(false);
        expect(
            checkReapply(handlers.updateModulator.canReapplyAfterDivergence, {
                type: 'updateModulator',
                payload: { modulatorId: MOD_ID, patch: { name: 'X' }, expectedPatch: null },
            })
        ).toBe(false);
        expect(
            checkReapply(handlers.removeMapping.canReapplyAfterDivergence, {
                type: 'removeMapping',
                payload: {
                    modulatorId: MOD_ID,
                    target: { targetTrackId: TRACK_ID, targetDeviceId: 'dev-1', targetParamId: 'cutoff' },
                    expectedMapping: null,
                },
            })
        ).toBe(false);
    });
});
