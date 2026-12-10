import { describe, expect, it, vi } from 'vitest';

import { copyDeviceStates } from '../copyDeviceStates';
import { setDeviceStateCopiers } from '../deviceStateCopiers';

describe('copyDeviceStates', () => {
    it('copies state between the devices at the same position and returns the rollbacks of those that had state', () => {
        const yeastRollback = vi.fn();
        const yeastCopier = vi.fn(() => yeastRollback);
        setDeviceStateCopiers({ yeast: yeastCopier });

        const rollbacks = copyDeviceStates(
            [
                { id: 'synth-a', type: 'synth' },
                { id: 'yeast-a', type: 'yeast' },
            ],
            [
                { id: 'synth-b', type: 'synth' },
                { id: 'yeast-b', type: 'yeast' },
            ]
        );

        expect(rollbacks).toEqual([yeastRollback]);
        expect(yeastCopier).toHaveBeenCalledExactlyOnceWith('yeast-a', 'yeast-b');
    });

    it('rolls back the copies already made and rethrows when a later copier throws', () => {
        const firstRollback = vi.fn();
        const failure = new Error('copy failed');
        setDeviceStateCopiers({
            yeast: () => firstRollback,
            bacteria: () => {
                throw failure;
            },
        });

        expect(() =>
            copyDeviceStates(
                [
                    { id: 'yeast-a', type: 'yeast' },
                    { id: 'bacteria-a', type: 'bacteria' },
                ],
                [
                    { id: 'yeast-b', type: 'yeast' },
                    { id: 'bacteria-b', type: 'bacteria' },
                ]
            )
        ).toThrow(failure);
        expect(firstRollback).toHaveBeenCalledOnce();
    });

    it('rolls back the earlier copies in reverse order and propagates the copier error', () => {
        const order: string[] = [];
        const failure = new Error('copy failed');
        setDeviceStateCopiers({
            yeast: (sourceId) => () => order.push(`rollback ${sourceId}`),
            bacteria: () => {
                throw failure;
            },
        });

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
                ]
            )
        ).toThrow(failure);
        expect(order).toEqual(['rollback yeast-c', 'rollback yeast-a']);
    });

    it('keeps rolling back and propagates the copier error when a later copy rollback throws', () => {
        const order: string[] = [];
        const failure = new Error('copy failed');
        setDeviceStateCopiers({
            yeast: (sourceId) => () => {
                order.push(`rollback ${sourceId}`);
                if (sourceId === 'yeast-c') {
                    throw new Error('rollback failed');
                }
            },
            bacteria: () => {
                throw failure;
            },
        });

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
                ]
            )
        ).toThrow(failure);
        expect(order).toEqual(['rollback yeast-c', 'rollback yeast-a']);
    });
});
