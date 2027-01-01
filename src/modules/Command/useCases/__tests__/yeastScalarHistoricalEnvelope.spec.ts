import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { compileCommandArgumentMetadata } from '../commandArgumentMetadata';
import { createVersionedCommandEnvelope } from '../createVersionedCommandEnvelope';
import { parseVersionedCommandEnvelope } from '../parseVersionedCommandEnvelope';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';

describe('Yeast scalar versioned history compatibility', () => {
    const payloads = [
        { processorId: 'processor', paramId: 'strum_ms', value: 42 },
        { deviceId: 'device-b', processorId: 'processor', paramId: 'strum_ms', value: 42, expectedValue: 500 },
        { deviceId: 'device-b', processorId: 'processor', paramId: 'strum_ms', value: 42, expectedValuePresent: false },
        {
            deviceId: 'device-b',
            processorId: 'processor',
            paramId: 'strum_ms',
            value: 42,
            expectedValuePresent: true,
            expectedValue: 42,
            deleteParameter: true,
        },
    ] satisfies Extract<AppAction, { type: 'setYeastProcessorParam' }>['payload'][];
    it.each(payloads)('parses stored scalar payload %# without requiring new fields', (payload) => {
        const action: AppAction = { type: 'setYeastProcessorParam', payload };
        const metadata = compileCommandArgumentMetadata(payload, action.type);
        const envelope = createVersionedCommandEnvelope({
            action,
            availableDeviceVersions: {},
            expectedEffect: 'Set scalar',
            normalizedProjectRevision: 'revision-1',
            objectReferences: metadata.objectReferences,
            parameterUnits: metadata.parameterUnits,
            reason: 'Stored scalar',
            time: metadata.time,
        });
        const parsed = parseVersionedCommandEnvelope(serializeVersionedCommandEnvelope(envelope));
        expect(parsed.status).toBe('valid');
        if (parsed.status !== 'valid') {
            throw new Error(parsed.reason);
        }
        expect(parsed.envelope.arguments).toEqual(payload);
    });
});
