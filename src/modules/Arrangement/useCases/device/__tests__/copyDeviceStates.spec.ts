import { describe, expect, it, vi } from 'vitest';

import { copyDeviceStates } from '../copyDeviceStates';
import { setDeviceStateCopiers } from '../deviceStateCopiers';

describe('copyDeviceStates', () => {
    it('copies state between the devices at the same position and reports the rollback of each that had state', () => {
        const yeastRollback = vi.fn();
        const yeastCopier = vi.fn(() => yeastRollback);
        setDeviceStateCopiers({ yeast: yeastCopier });
        const reported: (() => void)[] = [];

        copyDeviceStates(
            [
                { id: 'synth-a', type: 'synth' },
                { id: 'yeast-a', type: 'yeast' },
            ],
            [
                { id: 'synth-b', type: 'synth' },
                { id: 'yeast-b', type: 'yeast' },
            ],
            (rollback) => reported.push(rollback)
        );

        expect(reported).toEqual([yeastRollback]);
        expect(yeastCopier).toHaveBeenCalledExactlyOnceWith('yeast-a', 'yeast-b');
        expect(yeastRollback).not.toHaveBeenCalled();
    });

    it('reports each rollback in copy order as its copy is made', () => {
        const events: string[] = [];
        setDeviceStateCopiers({
            yeast: (sourceId) => {
                events.push(`copy ${sourceId}`);
                return () => undefined;
            },
        });
        let reportedCount = 0;

        copyDeviceStates(
            [
                { id: 'yeast-a', type: 'yeast' },
                { id: 'yeast-c', type: 'yeast' },
            ],
            [
                { id: 'yeast-b', type: 'yeast' },
                { id: 'yeast-d', type: 'yeast' },
            ],
            () => events.push(`reported ${++reportedCount}`)
        );

        expect(events).toEqual(['copy yeast-a', 'reported 1', 'copy yeast-c', 'reported 2']);
    });

    it('has reported the rollbacks of the copies already made when a later copier throws, and runs none of them', () => {
        const rollbackA = vi.fn();
        const rollbackC = vi.fn();
        const rollbacks = new Map([
            ['yeast-a', rollbackA],
            ['yeast-c', rollbackC],
        ]);
        const failure = new Error('copy failed');
        setDeviceStateCopiers({
            yeast: (sourceId) => {
                const rollback = rollbacks.get(sourceId);
                if (!rollback) {
                    throw new Error(`No rollback prepared for ${sourceId}`);
                }
                return rollback;
            },
            bacteria: () => {
                throw failure;
            },
        });
        const reported: (() => void)[] = [];

        expect(() =>
            copyDeviceStates(
                [
                    { id: 'yeast-a', type: 'yeast' },
                    { id: 'yeast-c', type: 'yeast' },
                    { id: 'bacteria-a', type: 'bacteria' },
                ],
                [
                    { id: 'yeast-b', type: 'yeast' },
                    { id: 'yeast-d', type: 'yeast' },
                    { id: 'bacteria-b', type: 'bacteria' },
                ],
                (rollback) => reported.push(rollback)
            )
        ).toThrow(failure);
        expect(reported).toEqual([rollbackA, rollbackC]);
        expect(rollbackA).not.toHaveBeenCalled();
        expect(rollbackC).not.toHaveBeenCalled();
    });
});
