import { afterEach, describe, expect, it } from 'vitest';

import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';

import { createAstCensusAnalyzer } from './commandDescribeReplayCensusFixture';

describe('command describe replay census and mutation self-test', () => {
    afterEach(() => {
        clearHandlerRegistry();
        transportStore.set(defaultTransportState);
    });

    it('performs mutation self-test on census analyzer helper', () => {
        const knownActionTypes = new Set(['setLoopRegion', 'restoreLoopRegion']);
        const baseHandlerMapSource = `
            import { handleSetLoopRegion } from './handlers/handleSetLoopRegion';
            export function getSyntheticHandlers() {
                return { setLoopRegion: handleSetLoopRegion };
            }
        `;
        const unvalidatedHandlerSource = `
            export const handleSetLoopRegion = createHandler({
                execute: () => ({ status: 'written' }),
                describe: () => ({
                    label: 'Set loop region',
                    inverseAction: { type: 'restoreLoopRegion', payload: {} },
                }),
                undoable: true,
            });
        `;
        const validatedHandlerSource = `
            export const handleSetLoopRegion = createHandler({
                execute: () => ({ status: 'written' }),
                describe: () => ({
                    label: 'Set loop region',
                    inverseAction: { type: 'restoreLoopRegion', payload: {} },
                }),
                validateSessionEntry: () => true,
                undoable: true,
            });
        `;

        // Mutation 1: inverse action 'restoreLoopRegion' excluded from replay contracts
        const uncontractedAnalyzer = createAstCensusAnalyzer(
            new Map([
                ['/virtual/getSyntheticHandlers.ts', baseHandlerMapSource],
                ['/virtual/handlers/handleSetLoopRegion.ts', validatedHandlerSource],
            ])
        );
        const uncontractedResult = uncontractedAnalyzer.runCensus({
            knownActionTypes,
            executableActionTypes: ['setLoopRegion'],
            handlerMapFiles: ['/virtual/getSyntheticHandlers.ts'],
            contracts: [],
        });
        expect(uncontractedResult.missingReplayContracts).toEqual(['setLoopRegion']);
        expect(uncontractedResult.missingEntryValidators).toEqual([]);

        // Mutation 2: 'restoreLoopRegion' registered as internal-replay, handler lacks validateSessionEntry
        const unvalidatedAnalyzer = createAstCensusAnalyzer(
            new Map([
                ['/virtual/getSyntheticHandlers.ts', baseHandlerMapSource],
                ['/virtual/handlers/handleSetLoopRegion.ts', unvalidatedHandlerSource],
            ])
        );
        const unvalidatedResult = unvalidatedAnalyzer.runCensus({
            knownActionTypes,
            executableActionTypes: ['setLoopRegion'],
            handlerMapFiles: ['/virtual/getSyntheticHandlers.ts'],
            contracts: [
                {
                    actionType: 'restoreLoopRegion',
                    operationVersion: 1,
                    role: 'internal-replay',
                    validateArguments: () => true,
                },
            ],
        });
        expect(unvalidatedResult.missingReplayContracts).toEqual([]);
        expect(unvalidatedResult.missingEntryValidators).toEqual(['setLoopRegion']);
    });
});
