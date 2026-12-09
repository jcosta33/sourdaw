import { describe, expect, it } from 'vitest';

import { MAX_THREAD_REQUEST_LENGTH, THREAD_CONTEXT_MAX_TURNS } from '../../models/ThreadContext';
import {
    ageCreativeThreadMirror,
    type CreativeThreadMirror,
    type CreativeThreadOutcome,
    decodeCreativeThreadMirror,
    encodeCreativeThreadMirror,
    withCreativeThreadOutcome,
} from '../creativeThreadSessionMirror';

const committed: CreativeThreadOutcome = {
    runId: 'run-commit',
    batchId: 'batch-commit',
    confirmationId: 'confirmation-commit',
    receiptId: 'receipt-commit',
    creativeAuthorityId: 'reading-commit',
    creativeInterpretation: 'A warm, restrained bass tone',
    request: 'Make the bass warmer',
    commands: [
        {
            name: 'setDeviceParameter',
            label: 'Lower the filter cutoff',
            targetTrackId: 'bass-track',
            arguments: { deviceId: 'bass-filter', paramId: 'cutoff', value: 220 },
        },
    ],
    newerTurns: 0,
};

const cancelled: CreativeThreadOutcome = {
    ...committed,
    runId: 'run-cancel',
    batchId: 'batch-cancel',
    confirmationId: 'confirmation-cancel',
    receiptId: null,
    creativeAuthorityId: 'reading-cancel',
    creativeInterpretation: 'An overdriven bass tone',
    request: 'Try an overdriven bass tone',
};

const mirror: CreativeThreadMirror = {
    version: 1,
    scope: { projectId: 'project-id', branchId: 'main', witness: 'document-frontier' },
    outcomes: [committed, cancelled],
};

describe('creative thread session mirror', () => {
    it('omits a malformed device setting while keeping the display hint and valid settled evidence', () => {
        const malformedSetting = {
            name: 'setDeviceParameter',
            label: 'Lower the filter resonance',
            targetTrackId: 'bass-track',
            arguments: { deviceId: 'bass-filter', paramId: 'resonance', value: 'too high' },
        };
        const stored = { ...committed, commands: [...committed.commands, malformedSetting] };

        expect(decodeCreativeThreadMirror(JSON.stringify({ ...mirror, outcomes: [stored, cancelled] }))).toStrictEqual({
            ...mirror,
            outcomes: [
                {
                    ...committed,
                    commands: [
                        ...committed.commands,
                        {
                            name: 'setDeviceParameter',
                            label: 'Lower the filter resonance',
                            targetTrackId: 'bass-track',
                        },
                    ],
                },
                cancelled,
            ],
        });
    });

    it.each([
        { name: 'an unsupported version', record: { ...mirror, version: 2 } },
        { name: 'a non-object scope', record: { ...mirror, scope: 'main' } },
        { name: 'a missing document witness', record: { ...mirror, scope: { ...mirror.scope, witness: '' } } },
        { name: 'a non-object outcome', record: { ...mirror, outcomes: [committed, 'cancelled'] } },
        { name: 'an invalid receipt identity', record: { ...mirror, outcomes: [{ ...committed, receiptId: '' }] } },
        { name: 'a non-list command field', record: { ...mirror, outcomes: [{ ...committed, commands: 'cutoff' }] } },
        {
            name: 'a command with an invalid label',
            record: { ...mirror, outcomes: [{ ...committed, commands: [{ name: 'addDevice', label: 17 }] }] },
        },
        {
            name: 'a request beyond the retained length',
            record: { ...mirror, outcomes: [{ ...committed, request: 'a'.repeat(MAX_THREAD_REQUEST_LENGTH + 1) }] },
        },
        {
            name: 'a turn outside the retained window',
            record: { ...mirror, outcomes: [{ ...committed, newerTurns: THREAD_CONTEXT_MAX_TURNS }] },
        },
        {
            name: 'two committed outcomes with different receipts',
            record: { ...mirror, outcomes: [committed, { ...cancelled, receiptId: 'another-commit' }] },
        },
        {
            name: 'a record beyond the storage length',
            record: { ...mirror, scope: { ...mirror.scope, witness: 'a'.repeat(16_384) } },
        },
    ])('refuses $name', ({ record }) => {
        expect(decodeCreativeThreadMirror(JSON.stringify(record))).toBeNull();
    });

    it('refuses to add a new outcome without its creative authority identity', () => {
        expect(
            withCreativeThreadOutcome(mirror.scope, { ...committed, creativeAuthorityId: '' }, [cancelled])
        ).toBeNull();
    });

    it('removes the expired outcome while advancing the one still in the window', () => {
        const expiring = {
            ...mirror,
            outcomes: [{ ...committed, newerTurns: THREAD_CONTEXT_MAX_TURNS - 1 }, cancelled],
        };
        const aged = ageCreativeThreadMirror(expiring);

        expect(decodeCreativeThreadMirror(encodeCreativeThreadMirror(aged))).toStrictEqual({
            ...mirror,
            outcomes: [{ ...cancelled, newerTurns: 1 }],
        });
    });
});
