import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { reconcileRetiredPunchWindow } from '../reconcileRetiredPunchWindow';
import { schedulerSession } from '../schedulerSession';

import type { TransportState } from '../../../models/TransportState';

type PunchTransport = Pick<TransportState, 'punchInEnabled' | 'isRecording' | 'punchInBeat' | 'punchOutBeat'>;

function punchTransport(overrides: Partial<PunchTransport> = {}): PunchTransport {
    return {
        punchInEnabled: true,
        isRecording: false,
        punchInBeat: 8,
        punchOutBeat: 12,
        ...overrides,
    };
}

function resetLatch(active = true): void {
    schedulerSession.punchRecordingActive = active;
    schedulerSession.automaticPunch = null;
}

describe('reconcileRetiredPunchWindow', () => {
    beforeEach(() => {
        resetLatch(true);
    });

    afterEach(() => {
        resetLatch(false);
    });

    it('stays latched while inside the armed punch window without pass re-entry', () => {
        reconcileRetiredPunchWindow({
            current: punchTransport(),
            punchScanBeat: 9,
            lateWrap: false,
            jumpToPosition: null,
            completedSeam: null,
            completedPendingSeam: false,
        });
        expect(schedulerSession.punchRecordingActive).toBe(true);
    });

    it('stays latched when an automatic punch controller is still attached', () => {
        schedulerSession.automaticPunch = {
            outBeat: 12,
            read: () => ({ status: 'pending' }),
            ready: () => false,
            dispose: () => undefined,
        };
        reconcileRetiredPunchWindow({
            current: punchTransport(),
            punchScanBeat: 13,
            lateWrap: true,
            jumpToPosition: 8,
            completedSeam: {},
            completedPendingSeam: true,
        });
        expect(schedulerSession.punchRecordingActive).toBe(true);
    });

    it('stays latched while transport is still recording', () => {
        reconcileRetiredPunchWindow({
            current: punchTransport({ isRecording: true }),
            punchScanBeat: 13,
            lateWrap: true,
            jumpToPosition: 8,
            completedSeam: {},
            completedPendingSeam: true,
        });
        expect(schedulerSession.punchRecordingActive).toBe(true);
    });

    it.each([
        ['lateWrap', { lateWrap: true }],
        ['jumpToPosition', { jumpToPosition: 8 }],
        ['completedSeam', { completedSeam: {} }],
        ['completedPendingSeam', { completedPendingSeam: true }],
    ] as const)('clears the latch on pass re-entry (%s) even inside a full-loop punch window', (_label, overrides) => {
        reconcileRetiredPunchWindow({
            current: punchTransport(),
            punchScanBeat: 8.5,
            lateWrap: false,
            jumpToPosition: null,
            completedSeam: null,
            completedPendingSeam: false,
            ...overrides,
        });
        expect(schedulerSession.punchRecordingActive).toBe(false);
    });

    it.each([
        ['punch disarmed', { punchInEnabled: false }, 9],
        ['before punchInBeat', {}, 7.5],
        ['at punchOutBeat', {}, 12],
        ['past punchOutBeat', {}, 13],
    ] as const)('clears the latch when %s', (_label, transportOverrides, punchScanBeat) => {
        reconcileRetiredPunchWindow({
            current: punchTransport(transportOverrides),
            punchScanBeat,
            lateWrap: false,
            jumpToPosition: null,
            completedSeam: null,
            completedPendingSeam: false,
        });
        expect(schedulerSession.punchRecordingActive).toBe(false);
    });
});
