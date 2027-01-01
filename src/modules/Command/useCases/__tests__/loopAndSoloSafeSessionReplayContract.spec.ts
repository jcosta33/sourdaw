import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';

import { internalReplayOwnerValidationByActionType } from '../../models/InternalReplayOwnerValidation';
import { clearHandlerRegistry, registerHandlerMap } from '../../stores/handlerRegistry';
import { getInternalUndoSessionReplayContracts } from '../getInternalUndoSessionReplayContracts';

import type { HandlerSessionActionEntry } from '#/utils/handlerContract';

describe('loop and soloSafe session replay contracts and validation', () => {
    beforeEach(() => {
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap(getArrangementHandlers());
        transportStore.set(defaultTransportState);
    });

    afterEach(() => {
        clearHandlerRegistry();
    });

    it('maps restoreLoopRegion and restoreSoloSafe as required internal replay', () => {
        expect(internalReplayOwnerValidationByActionType.restoreLoopRegion).toBe('required');
        expect(internalReplayOwnerValidationByActionType.restoreSoloSafe).toBe('required');
    });

    it('includes internal replay and toggle contracts in getInternalUndoSessionReplayContracts and excludes executable commands', () => {
        const contracts = getInternalUndoSessionReplayContracts();
        const getContract = (actionType: string) => contracts.find((c) => c.actionType === actionType);

        expect(getContract('restoreLoopRegion')).toMatchObject({ role: 'internal-replay', operationVersion: 1 });
        expect(getContract('restoreSoloSafe')).toMatchObject({ role: 'internal-replay', operationVersion: 1 });
        expect(getContract('toggleLoop')).toMatchObject({ role: 'forward', operationVersion: 1 });
        expect(getContract('toggleSoloSafe')).toMatchObject({ role: 'forward', operationVersion: 1 });
        expect(getContract('setLoopRegion')).toBeUndefined();
        expect(getContract('setLoopEnabled')).toBeUndefined();
        expect(getContract('setSoloSafe')).toBeUndefined();
    });

    describe('restoreLoopRegion argument validation', () => {
        const validate = getTransportHandlers().restoreLoopRegion.validateSessionActionArguments;

        it('accepts valid payloads', () => {
            expect(
                validate?.({
                    expected: { loopStart: 0, loopEnd: 4, isLooping: true },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                })
            ).toBe(true);
        });

        it.each([
            {
                name: 'expected equals replacement',
                payload: {
                    expected: { loopStart: 0, loopEnd: 4, isLooping: true },
                    replacement: { loopStart: 0, loopEnd: 4, isLooping: true },
                },
            },
            {
                name: 'negative loopStart',
                payload: {
                    expected: { loopStart: -1, loopEnd: 4, isLooping: true },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
            {
                name: 'loopEnd < loopStart',
                payload: {
                    expected: { loopStart: 4, loopEnd: 2, isLooping: true },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
            {
                name: 'isLooping true with equal start and end',
                payload: {
                    expected: { loopStart: 2, loopEnd: 2, isLooping: true },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
            {
                name: 'NaN loopStart',
                payload: {
                    expected: { loopStart: Number.NaN, loopEnd: 4, isLooping: false },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
            {
                name: 'Infinity loopEnd',
                payload: {
                    expected: { loopStart: 0, loopEnd: Number.POSITIVE_INFINITY, isLooping: false },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
            {
                name: 'missing expected',
                payload: { replacement: { loopStart: 0, loopEnd: 0, isLooping: false } },
            },
            {
                name: 'extra property',
                payload: {
                    expected: { loopStart: 0, loopEnd: 4, isLooping: false },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                    extra: true,
                },
            },
            {
                name: 'non-record expected',
                payload: {
                    expected: null,
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
            {
                name: 'expected missing isLooping',
                payload: {
                    expected: { loopStart: 0, loopEnd: 4 },
                    replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                },
            },
        ])('rejects invalid payload: $name', ({ payload }) => {
            expect(validate?.(payload)).toBe(false);
        });
    });

    describe('restoreSoloSafe argument validation', () => {
        const validate = getArrangementHandlers().restoreSoloSafe.validateSessionActionArguments;

        it('accepts valid payloads', () => {
            expect(validate?.({ trackId: 'track-1', expected: true, replacement: false })).toBe(true);
        });

        it.each([
            { name: 'expected equals replacement', payload: { trackId: 'track-1', expected: true, replacement: true } },
            { name: 'empty trackId', payload: { trackId: '', expected: true, replacement: false } },
            { name: 'non-boolean expected', payload: { trackId: 'track-1', expected: 'true', replacement: false } },
            { name: 'non-boolean replacement', payload: { trackId: 'track-1', expected: true, replacement: 0 } },
            { name: 'missing trackId', payload: { expected: true, replacement: false } },
            {
                name: 'extra property',
                payload: { trackId: 'track-1', expected: true, replacement: false, extra: true },
            },
        ])('rejects invalid payload: $name', ({ payload }) => {
            expect(validate?.(payload)).toBe(false);
        });
    });

    describe('handler session entry validations', () => {
        function validateMalformedEntry(
            validate: ((entry: HandlerSessionActionEntry) => boolean) | undefined,
            entry: unknown
        ): boolean | undefined {
            return validate?.(entry as HandlerSessionActionEntry);
        }

        it('validates setLoopRegion session entries and real describe outputs', () => {
            const handlers = getTransportHandlers();
            transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 0, isLooping: false });
            const described = handlers.setLoopRegion.describe({
                type: 'setLoopRegion',
                payload: { startBeat: 4, endBeat: 12 },
            });
            expect(described).toBeDefined();

            const entry = {
                action: { type: 'setLoopRegion' as const, payload: { startBeat: 4, endBeat: 12 } },
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handlers.setLoopRegion.validateSessionEntry?.(entry)).toBe(true);

            const invalidEntry = {
                ...entry,
                inverseAction: {
                    type: 'restoreLoopRegion' as const,
                    payload: {
                        expected: { loopStart: 4, loopEnd: 12, isLooping: true },
                        replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
                    },
                },
            };
            expect(handlers.setLoopRegion.validateSessionEntry?.(invalidEntry)).toBe(false);

            const malformedEntries: readonly unknown[] = [
                { ...entry, inverseAction: null },
                {
                    ...entry,
                    inverseAction: { type: 'restoreLoopRegion', payload: { expected: null } },
                },
                { ...entry, action: { type: 'toggleLoop' } },
                { ...entry, action: { type: 'setLoopRegion', payload: null } },
                { ...entry, action: { type: 'setLoopRegion', payload: { startBeat: Number.NaN, endBeat: 12 } } },
                { ...entry, action: { type: 'setLoopRegion', payload: { startBeat: '4', endBeat: 12 } } },
            ];
            for (const malformed of malformedEntries) {
                expect(validateMalformedEntry(handlers.setLoopRegion.validateSessionEntry, malformed)).toBe(false);
            }
        });

        it('validates setLoopEnabled session entries and real describe outputs', () => {
            const handlers = getTransportHandlers();
            transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 0, isLooping: false });
            const described = handlers.setLoopEnabled.describe({
                type: 'setLoopEnabled',
                payload: { enabled: true },
            });
            expect(described).toBeDefined();

            const entry = {
                action: { type: 'setLoopEnabled' as const, payload: { enabled: true } },
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handlers.setLoopEnabled.validateSessionEntry?.(entry)).toBe(true);

            // Simple toggle case when loopStart/loopEnd are active and isLooping is false
            transportStore.set({ ...defaultTransportState, loopStart: 2, loopEnd: 6, isLooping: false });
            const describedToggle = handlers.setLoopEnabled.describe({
                type: 'setLoopEnabled',
                payload: { enabled: true },
            });
            expect(describedToggle).toBeDefined();
            const entryToggle = {
                action: { type: 'setLoopEnabled' as const, payload: { enabled: true } },
                inverseAction: describedToggle.inverseAction ?? null,
                redoAction: describedToggle.redoAction,
            };
            expect(handlers.setLoopEnabled.validateSessionEntry?.(entryToggle)).toBe(true);

            const invalidEntry = {
                action: { type: 'setLoopEnabled' as const, payload: { enabled: false } },
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handlers.setLoopEnabled.validateSessionEntry?.(invalidEntry)).toBe(false);

            const malformedEntries: readonly unknown[] = [
                {
                    action: { type: 'setLoopEnabled', payload: { enabled: true } },
                    inverseAction: null,
                    redoAction: undefined,
                },
                { ...entry, action: { type: 'toggleLoop' } },
                { ...entry, action: { type: 'setLoopEnabled', payload: null } },
                { ...entry, action: { type: 'setLoopEnabled', payload: { enabled: 'true' } } },
                { ...entry, action: { type: 'setLoopEnabled', payload: { enabled: true, extra: true } } },
                { ...entry, action: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: true } } },
                {
                    action: { type: 'setLoopEnabled', payload: { enabled: true } },
                    inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redoAction: undefined,
                },
                {
                    action: { type: 'setLoopEnabled', payload: { enabled: true } },
                    inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redoAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
                },
                {
                    action: { type: 'setLoopEnabled', payload: { enabled: true } },
                    inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redoAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: true } },
                },
                {
                    action: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: true } },
                    inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redoAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
                },
                {
                    action: { type: 'setLoopEnabled', payload: { enabled: true } },
                    inverseAction: {
                        type: 'setLoopEnabled',
                        payload: { enabled: false, expectedEnabled: true, extra: 1 },
                    },
                    redoAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
                },
                {
                    action: { type: 'setLoopEnabled', payload: { enabled: true } },
                    inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: false } },
                    redoAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
                },
                {
                    ...entry,
                    action: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: true } },
                },
            ];
            for (const malformed of malformedEntries) {
                expect(validateMalformedEntry(handlers.setLoopEnabled.validateSessionEntry, malformed)).toBe(false);
            }

            // Legacy unguarded plain toggle session entry remains accepted.
            expect(
                validateMalformedEntry(handlers.setLoopEnabled.validateSessionEntry, {
                    action: { type: 'setLoopEnabled', payload: { enabled: true } },
                    inverseAction: { type: 'setLoopEnabled', payload: { enabled: false } },
                    redoAction: undefined,
                })
            ).toBe(true);

            // Guarded plain toggle session entry with matching action expectedEnabled is accepted.
            expect(
                validateMalformedEntry(handlers.setLoopEnabled.validateSessionEntry, {
                    action: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
                    inverseAction: { type: 'setLoopEnabled', payload: { enabled: false, expectedEnabled: true } },
                    redoAction: { type: 'setLoopEnabled', payload: { enabled: true, expectedEnabled: false } },
                })
            ).toBe(true);
        });

        it('validates toggleLoop session entries and real describe outputs', () => {
            const handlers = getTransportHandlers();
            transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 4, isLooping: true });
            const described = handlers.toggleLoop.describe({ type: 'toggleLoop' });
            expect(described).toBeDefined();

            const entry = {
                action: { type: 'toggleLoop' as const, payload: undefined },
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(handlers.toggleLoop.validateSessionEntry?.(entry)).toBe(true);

            const nonTogglingLoopPair = {
                action: { type: 'toggleLoop' as const, payload: undefined },
                inverseAction: {
                    type: 'restoreLoopRegion' as const,
                    payload: {
                        expected: { loopStart: 0, loopEnd: 8, isLooping: false },
                        replacement: { loopStart: 0, loopEnd: 4, isLooping: false },
                    },
                },
                redoAction: {
                    type: 'restoreLoopRegion' as const,
                    payload: {
                        expected: { loopStart: 0, loopEnd: 4, isLooping: false },
                        replacement: { loopStart: 0, loopEnd: 8, isLooping: false },
                    },
                },
            };
            expect(handlers.toggleLoop.validateSessionEntry?.(nonTogglingLoopPair)).toBe(false);

            const malformedEntries: readonly unknown[] = [
                { ...entry, action: { type: 'toggleLoop', payload: { extra: true } } },
                { ...entry, action: { type: 'setLoopEnabled', payload: { enabled: true } } },
            ];
            for (const malformed of malformedEntries) {
                expect(validateMalformedEntry(handlers.toggleLoop.validateSessionEntry, malformed)).toBe(false);
            }
        });

        it('validates setSoloSafe session entries and real describe outputs', () => {
            const arrangement = getArrangementHandlers();
            const track = {
                ...createTrack({ name: 'Vocal', kind: 'audio', withoutDefaultDevice: true }),
                id: 'track-1',
                soloSafe: false,
            };
            trackStore.set({ tracks: [track], selectedTrackId: track.id });

            const described = arrangement.setSoloSafe.describe({
                type: 'setSoloSafe',
                payload: { trackId: track.id, soloSafe: true },
            });
            expect(described).toBeDefined();

            const entry = {
                action: { type: 'setSoloSafe' as const, payload: { trackId: track.id, soloSafe: true } },
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(arrangement.setSoloSafe.validateSessionEntry?.(entry)).toBe(true);

            const invalidEntry = {
                ...entry,
                inverseAction: {
                    type: 'restoreSoloSafe' as const,
                    payload: { trackId: track.id, expected: true, replacement: true },
                },
            };
            expect(arrangement.setSoloSafe.validateSessionEntry?.(invalidEntry)).toBe(false);

            const malformedEntries: readonly unknown[] = [
                {
                    ...entry,
                    inverseAction: {
                        type: 'restoreSoloSafe',
                        payload: { trackId: 'track-2', expected: true, replacement: false },
                    },
                },
                {
                    ...entry,
                    redoAction: {
                        type: 'restoreSoloSafe',
                        payload: { trackId: 'track-2', expected: false, replacement: true },
                    },
                },
                {
                    ...entry,
                    redoAction: {
                        type: 'restoreSoloSafe',
                        payload: { trackId: track.id, expected: true, replacement: false },
                    },
                },
                { ...entry, action: { type: 'toggleSoloSafe', payload: { trackId: track.id } } },
                { ...entry, action: { type: 'setSoloSafe', payload: null } },
                { ...entry, action: { type: 'setSoloSafe', payload: { trackId: '', soloSafe: true } } },
                { ...entry, action: { type: 'setSoloSafe', payload: { trackId: track.id, soloSafe: 'true' } } },
            ];
            for (const malformed of malformedEntries) {
                expect(validateMalformedEntry(arrangement.setSoloSafe.validateSessionEntry, malformed)).toBe(false);
            }
        });

        it('validates toggleSoloSafe session entries and real describe outputs', () => {
            const arrangement = getArrangementHandlers();
            const track = {
                ...createTrack({ name: 'Vocal', kind: 'audio', withoutDefaultDevice: true }),
                id: 'track-1',
                soloSafe: false,
            };
            trackStore.set({ tracks: [track], selectedTrackId: track.id });

            const described = arrangement.toggleSoloSafe.describe({
                type: 'toggleSoloSafe',
                payload: { trackId: track.id },
            });
            expect(described).toBeDefined();

            const entry = {
                action: { type: 'toggleSoloSafe' as const, payload: { trackId: track.id } },
                inverseAction: described.inverseAction ?? null,
                redoAction: described.redoAction,
            };
            expect(arrangement.toggleSoloSafe.validateSessionEntry?.(entry)).toBe(true);

            const malformedEntries: readonly unknown[] = [
                { ...entry, action: { type: 'setSoloSafe', payload: { trackId: track.id, soloSafe: true } } },
                { ...entry, action: { type: 'toggleSoloSafe', payload: null } },
                { ...entry, action: { type: 'toggleSoloSafe', payload: { trackId: '' } } },
                { ...entry, action: { type: 'toggleSoloSafe', payload: { trackId: 123 } } },
            ];
            for (const malformed of malformedEntries) {
                expect(validateMalformedEntry(arrangement.toggleSoloSafe.validateSessionEntry, malformed)).toBe(false);
            }
        });
    });
});
