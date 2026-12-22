import { describe, expect, it } from 'vitest';

import { HarnessError } from '../listening/runner/harnessError.ts';
import { prepareHost, type PreparationDependencies } from '../listening/runner/hostPreparation.ts';
import { createRunRecord } from '../listening/runner/runRecord.ts';

function newRecord() {
    return createRunRecord({
        scenarioId: 'prepare',
        scenarioPath: 'prepare.json',
        scenarioSha256: '0'.repeat(64),
        laneHead: 'head',
        buildInputs: [],
        lockPath: 'lock',
        restorePath: 'restore',
    });
}

/** Doubles that log their order of use; nothing here reads a real device or record. */
function harness(overrides: Partial<PreparationDependencies> = {}) {
    const events: string[] = [];
    const deps: Partial<PreparationDependencies> = {
        recover: () => {
            events.push('recover');
            return null;
        },
        snapshot: () => {
            events.push('snapshot');
            return { output: 'Built-in Speakers', input: 'BlackHole 2ch' };
        },
        log: () => undefined,
        ...overrides,
    };
    return { events, deps };
}

describe('preparing the host for a live run (#8651)', () => {
    it('recovers before it snapshots, and records the snapshot', () => {
        const { events, deps } = harness();
        const record = newRecord();

        const snapshot = prepareHost(record, deps);

        expect(events).toEqual(['recover', 'snapshot']);
        expect(snapshot.output).toBe('Built-in Speakers');
        expect(record.devices.before).toEqual(snapshot);
    });

    it('takes no snapshot when the recovery refuses', () => {
        const { events, deps } = harness();
        const refusing: Partial<PreparationDependencies> = {
            ...deps,
            recover: () => {
                events.push('recover');
                throw new HarnessError('old app still alive');
            },
        };

        expect(() => prepareHost(newRecord(), refusing)).toThrow(/old app still alive/u);
        expect(events).toEqual(['recover']);
    });

    it('refuses an output that is already BlackHole, and tells the owner to set the real one', () => {
        const { deps } = harness({ snapshot: () => ({ output: 'BlackHole 2ch', input: 'Mic' }) });

        expect(() => prepareHost(newRecord(), deps)).toThrow(
            /Set the real output device by hand once no app process of an earlier run is alive/u
        );
    });

    it('accepts an input on BlackHole', () => {
        const { deps } = harness();

        expect(prepareHost(newRecord(), deps).input).toBe('BlackHole 2ch');
    });
});
