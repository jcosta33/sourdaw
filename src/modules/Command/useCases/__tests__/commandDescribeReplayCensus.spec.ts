import { afterEach, describe, expect, it } from 'vitest';

import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { clearHandlerRegistry } from '../../stores/handlerRegistry';
import { executableAppActionDescriptors } from '../executableAppActionRegistry';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

import {
    PRE_EXISTING_MISSING_REPLAY_CONTRACTS,
    PRE_EXISTING_MISSING_ENTRY_VALIDATORS,
    collectDescribeReplayCensus,
} from './commandDescribeReplayCensusFixture';

describe('command describe replay census and mutation self-test', () => {
    // The census parses the production handler-map graph and takes ~4.7 s when run alone,
    // leaving no safe margin under the 5 s default.
    const censusTestTimeoutMs = 30_000;

    afterEach(() => {
        clearHandlerRegistry();
        transportStore.set(defaultTransportState);
    });

    it(
        'inspects all executable commands and matches pre-existing allowlists',
        () => {
            const contracts = getInternalUndoSessionReplayContracts();
            const internalReplayTypes = new Set(
                contracts.filter((c) => c.role === 'internal-replay').map((c) => c.actionType)
            );
            const forwardTypes = new Set(contracts.filter((c) => c.role === 'forward').map((c) => c.actionType));
            const census = collectDescribeReplayCensus();

            expect(census.inspectedCount).toBe(executableAppActionDescriptors.length);
            expect(internalReplayTypes.has('restoreLoopRegion')).toBe(true);
            expect(internalReplayTypes.has('restoreSoloSafe')).toBe(true);
            expect(forwardTypes.has('toggleLoop')).toBe(true);
            expect(forwardTypes.has('toggleSoloSafe')).toBe(true);

            expect(census.missingReplayContracts).toEqual(PRE_EXISTING_MISSING_REPLAY_CONTRACTS);
            expect(census.missingEntryValidators).toEqual(PRE_EXISTING_MISSING_ENTRY_VALIDATORS);
        },
        censusTestTimeoutMs
    );
});
