import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { getBacteriaHandlers } from '#/modules/Bacteria/useCases';
import { clearHandlerRegistry, undoStore } from '#/modules/Command/stores';
import { getExecutableCommandRegistrations, registerProductionCommandHandlers } from '#/modules/Command/useCases';
import { getCrustHandlers } from '#/modules/Crust/useCases';
import { getElasticAudioHandlers } from '#/modules/ElasticAudio/useCases';
import { getGlutenHandlers } from '#/modules/Gluten/useCases';
import { getGrinderHandlers } from '#/modules/Grinder/useCases';
import { getLevainHandlers } from '#/modules/Levain/useCases';
import { getProofHandlers } from '#/modules/Proof/useCases';
import { getToasterHandlers } from '#/modules/Toaster/useCases';

import { getProductionCommandHandlerMaps } from '../getProductionCommandHandlerMaps';

const UNDO_SESSION_KEY = 'sourdaw-undo-session';

function handlerCanJoinBatch(handler: unknown): boolean {
    if (typeof handler !== 'object' || handler === null) {
        return false;
    }
    const candidate = handler as Record<string, unknown>;
    return (
        candidate.batchExecution === 'singleton' ||
        (candidate.batchRestriction === undefined && typeof candidate.validate === 'function')
    );
}

describe('getProductionCommandHandlerMaps', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    afterEach(() => {
        clearHandlerRegistry();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
    });

    it('assembles the complete duplicate-free production handler set before canonical validation', () => {
        sessionStorage.setItem(
            UNDO_SESSION_KEY,
            JSON.stringify({
                // Oldest first, and the current action is newest: a rejected
                // entry strands every entry older than it.
                past: [
                    {
                        id: 'retired-action',
                        kind: 'action',
                        label: 'Retired action',
                        action: { type: 'retiredFutureAction' },
                        inverseAction: { type: 'retiredFutureAction' },
                        timestamp: 1,
                        source: 'ai',
                    },
                    {
                        id: 'stale-current-action',
                        kind: 'action',
                        label: 'Stale current action',
                        action: { type: 'setTempo', payload: { bpm: 140 } },
                        actionOperationVersion: 2,
                        inverseAction: { type: 'setTempo', payload: { bpm: 128 } },
                        inverseActionOperationVersion: 2,
                        timestamp: 2,
                        source: 'ai',
                    },
                    {
                        id: 'current-action',
                        kind: 'action',
                        label: 'Current action',
                        action: { type: 'setTempo', payload: { bpm: 128 } },
                        inverseAction: { type: 'setTempo', payload: { bpm: 120 } },
                        timestamp: 3,
                        source: 'manual',
                    },
                ],
                future: [],
            })
        );
        const handlerMaps = getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true });
        const actionTypes = handlerMaps.flatMap((handlerMap) => Object.keys(handlerMap));
        const allHandlers = handlerMaps.flatMap((handlerMap) =>
            Object.entries(handlerMap).map(([actionType, handler]) => ({ actionType, handler: handler as unknown }))
        );

        // Pattern instance actions share the Arrangement map rather than a separate map.
        expect(handlerMaps).toHaveLength(46);
        expect(new Set(actionTypes).size).toBe(actionTypes.length);
        const arrangementHandlers = getArrangementHandlers();
        for (const actionType of [
            'createPatternInstance',
            'detachPatternInstance',
            'restorePatternInstanceLink',
        ] as const) {
            expect(allHandlers.filter((entry) => entry.actionType === actionType)).toEqual([
                { actionType, handler: arrangementHandlers[actionType] },
            ]);
        }
        const elasticHandlers = getElasticAudioHandlers();
        for (const actionType of [
            'openElasticEditor',
            'closeElasticEditor',
            'elasticSetSensitivity',
            'elasticSetTool',
            'setWarpAlgorithm',
            'setWarpPitchShift',
        ] as const) {
            expect(allHandlers.filter((entry) => entry.actionType === actionType)).toEqual([
                { actionType, handler: elasticHandlers[actionType] },
            ]);
        }
        expect(actionTypes).toContain('editTempoMap');
        expect(actionTypes).toContain('restoreTempoMapEdit');
        expect(allHandlers.filter(({ actionType }) => actionType === 'setBacteriaFactoryPatch')).toEqual([
            { actionType: 'setBacteriaFactoryPatch', handler: getBacteriaHandlers().setBacteriaFactoryPatch },
        ]);
        expect(allHandlers.filter(({ actionType }) => actionType === 'setToasterFactoryKit')).toEqual([
            { actionType: 'setToasterFactoryKit', handler: getToasterHandlers().setToasterFactoryKit },
        ]);
        expect(allHandlers.filter(({ actionType }) => actionType === 'setToasterMasterGain')).toEqual([
            { actionType: 'setToasterMasterGain', handler: getToasterHandlers().setToasterMasterGain },
        ]);
        expect(allHandlers.filter(({ actionType }) => actionType === 'setCrustFactoryPreset')).toEqual([
            { actionType: 'setCrustFactoryPreset', handler: getCrustHandlers().setCrustFactoryPreset },
        ]);
        expect(allHandlers.filter(({ actionType }) => actionType === 'setGlutenFactoryPreset')).toEqual([
            { actionType: 'setGlutenFactoryPreset', handler: getGlutenHandlers().setGlutenFactoryPreset },
        ]);
        expect(allHandlers.filter(({ actionType }) => actionType === 'setGrinderFactoryPreset')).toEqual([
            { actionType: 'setGrinderFactoryPreset', handler: getGrinderHandlers().setGrinderFactoryPreset },
        ]);
        expect(allHandlers.filter(({ actionType }) => actionType === 'setProofPatchSelection')).toEqual([
            { actionType: 'setProofPatchSelection', handler: getProofHandlers().setProofPatchSelection },
        ]);
        expect(allHandlers.filter(({ actionType }) => actionType === 'setLevainIdentity')).toEqual([
            { actionType: 'setLevainIdentity', handler: getLevainHandlers().setLevainIdentity },
        ]);
        expect(
            allHandlers.filter(({ handler }) => !handlerCanJoinBatch(handler)).map(({ actionType }) => actionType)
        ).toEqual([]);

        registerProductionCommandHandlers(handlerMaps);

        expect(undoStore.value?.past.map((entry) => entry.label)).toEqual(['Current action']);

        const registrations = getExecutableCommandRegistrations();
        expect(registrations).toHaveLength(125);
        expect(registrations.map(({ actionType }) => actionType)).toContain('editMidiNotes');
        expect(registrations.map(({ actionType }) => actionType)).toContain('stripSilence');
        expect(registrations.map(({ actionType }) => actionType)).toContain('extractGroove');
        expect(registrations.map(({ actionType }) => actionType)).toContain('applyGroove');
        for (const actionType of ['hideTrack', 'disableTrack', 'setTrackNotes', 'foldTrack', 'setTrackHeight']) {
            expect(registrations.map((registration) => registration.actionType)).toContain(actionType);
        }
        expect(registrations.map(({ actionType }) => actionType)).toContain('setCompRegion');
        expect(registrations.map(({ actionType }) => actionType)).toContain('quantizeTransients');
        expect(registrations.map(({ actionType }) => actionType)).toContain('setProductionBrief');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('editTempoMap');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('restoreTempoMapEdit');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setBacteriaFactoryPatch');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setProofPatchSelection');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setToasterFactoryKit');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setToasterMasterGain');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setCrustFactoryPreset');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setGlutenFactoryPreset');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setGrinderFactoryPreset');
        expect(registrations.map(({ actionType }) => actionType)).not.toContain('setLevainIdentity');
        expect(registrations.every((registration) => typeof registration.handler.execute === 'function')).toBe(true);
        expect(
            registrations
                .filter(
                    ({ handler }) =>
                        handler.batchExecution !== 'singleton' &&
                        (handler.batchRestriction !== undefined || typeof handler.validate !== 'function')
                )
                .map(({ actionType }) => actionType)
        ).toEqual([]);
        expect(
            registrations.every(
                ({ handler }) =>
                    handler.batchRestriction !== 'missing-validation' || handler.batchExecution === 'singleton'
            )
        ).toBe(true);
    });
});
