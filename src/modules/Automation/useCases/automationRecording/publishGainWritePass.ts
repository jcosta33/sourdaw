import { getObjectId } from '@automerge/automerge';

import { isAutomergeStorageMutationOwned } from '#/infra/store/storage/createAutomergeStorage';
import { captureProjectRootIdentity, getCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { valuesEqual } from '#/utils/structuralEquality';

import { type AutomationLane } from '../../models/Automation';
import { findRawAutomationLane } from '../../services/findRawAutomationLane';
import {
    automationStore,
    flushAutomationRecordingWrite,
    is_exact_automation_point,
    stageAutomationRecordedLane,
} from '../../stores/automationStore';
import { readAutomationWritePassComp } from '../../stores/readAutomationWritePassComp';

import { type RecordingSession } from './recordingSessionState';

type Pin = NonNullable<RecordingSession['gainWriteIdentity']>;
type Result =
    { status: 'published' | 'staged'; pin: Pin; warning?: unknown } | { status: 'retained'; pin: Pin; error: unknown };

function hasPinnedAuthority(
    pin: Pin,
    laneId: string,
    rootIdentity: string,
    laneObjectId: ReturnType<typeof getObjectId> | undefined
): boolean {
    return (
        pin.laneObjectId !== null &&
        pin.rootIdentity === rootIdentity &&
        pin.laneId === laneId &&
        pin.laneObjectId === laneObjectId
    );
}

export function publishGainWritePass(before: AutomationLane, after: AutomationLane, expectedPin?: Pin): Result {
    const rootIdentity = captureProjectRootIdentity();
    const document = getCrdtDoc('root');
    const raw = document && findRawAutomationLane(document, before.id);
    const laneObjectId = raw && getObjectId(raw);
    const pin = expectedPin ?? { rootIdentity, laneId: before.id, laneObjectId: null };
    if (!hasPinnedAuthority(pin, before.id, rootIdentity, laneObjectId)) {
        return {
            status: 'retained',
            pin,
            error: new Error('The gain recording belongs to a different project or lane.'),
        };
    }
    function isPublished(): boolean {
        const committed = getCrdtDoc('root');
        const lane = committed && findRawAutomationLane(committed, before.id);
        return Boolean(
            lane &&
            captureProjectRootIdentity() === pin.rootIdentity &&
            getObjectId(lane) === pin.laneObjectId &&
            valuesEqual(lane.points, after.points) &&
            valuesEqual(readAutomationWritePassComp(lane, is_exact_automation_point), after.writePassComp)
        );
    }
    try {
        if (!isAutomergeStorageMutationOwned()) {
            flushAutomationRecordingWrite();
        }
        stageAutomationRecordedLane(before, after, pin);
        if (isAutomergeStorageMutationOwned()) {
            return { status: 'staged', pin };
        }
        flushAutomationRecordingWrite();
        if (isPublished()) {
            return { status: 'published', pin };
        }
        throw new Error('The gain recording has not reached the project document.');
    } catch (error) {
        try {
            if (isPublished()) {
                return { status: 'published', pin, warning: error };
            }
            automationStore.hydrate();
            return { status: 'retained', pin, error };
        } catch (projectionError) {
            const failure = new AggregateError(
                [error, projectionError],
                'Gain publication and projection both failed.'
            );
            return {
                status: 'retained',
                pin,
                error: failure,
            };
        }
    }
}
