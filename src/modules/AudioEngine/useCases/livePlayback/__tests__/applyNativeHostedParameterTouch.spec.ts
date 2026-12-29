import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type AudioGraphBackend, type AudioGraphHostedParameterTouchCommand,
    type NativeHostedParameterTouchReceipt } from '../../../models/AudioGraphBackend';
import { applyNativeHostedParameterTouch } from '../applyNativeHostedParameterTouch';
import { isNativeHostedTouchHeld } from '../isNativeHostedTouchHeld';
import { nativeHostedTouchOwners } from '../nativeHostedTouchOwners';
import { nativeLiveAutomationWriter } from '../nativeLiveAutomationWriterState';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';

type Command = AudioGraphHostedParameterTouchCommand;
const target = { kind: 'device-parameter', trackId: 'track', deviceId: 'device', parameterId: '4' } as const;
function command(gesture: number, operation: Command['operation']): Command {
    const identity = { kind: 'hosted-parameter-touch', target, instanceId: 'instance', generation: 55, gesture } as const;
    return operation === 'release' ? { ...identity, operation } : { ...identity, operation, value: 0.7 };
}
let replies: NativeHostedParameterTouchReceipt[];
let fence: number;
function reply(gesture: number, operation: Command['operation'], disposition: 'applied' | 'unobserved' | 'refused',
    ownership: 'none' | 'matching' | 'different' = 'none'): NativeHostedParameterTouchReceipt {
    const identity = { instanceId: 'instance', generation: 55, gesture, operation };
    if (disposition === 'applied') {
        return { ...identity, disposition, frame: 36_000, loopWraps: 2, beat: 7, sampleRate: 48_000 };
    }
    if (disposition === 'refused') {
        return { ...identity, disposition, reason: 'native refusal', ownership };
    }
    return { ...identity, disposition, reason: 'callback unobserved' };
}
const apply = vi.fn<AudioGraphBackend['apply']>(async () => ({
    acceptance: 'accepted', application: 'applied', runtimeRevision: 1, reports: [],
    engineIncarnation: 'engine:1', admittedBatch: ++fence, hostedParameterTouches: replies,
}));

describe('callback-owned hosted Touch arbitration', () => {
    beforeEach(() => {
        fence = 0;
        replies = [];
        nativeHostedTouchOwners.clear();
        nativeLiveAutomationWriter.pass = null;
        nativeLiveAutomationWriter.pendingRearm = null;
        nativeLiveGraphSession.pending = Promise.resolve();
        nativeLiveGraphSession.backend = { backendId: 'native-test-boundary', apply, dispose: () => {} };
        nativeLiveGraphSession.rolling = true;
        nativeLiveGraphSession.carriedStripIds = new Set(['track']);
        nativeLiveGraphSession.nativeChainByStripId = new Map([['track', ['device']]]);
    });
    afterEach(() => {
        nativeHostedTouchOwners.clear();
        nativeLiveGraphSession.backend = null;
        nativeLiveGraphSession.rolling = false;
        nativeLiveGraphSession.carriedStripIds = new Set();
        nativeLiveGraphSession.nativeChainByStripId = new Map();
        nativeLiveAutomationWriter.pendingRearm = null;
    });

    it('never promotes queue admission into recording authority and reconciles an uncertain terminal', async () => {
        expect((await applyNativeHostedParameterTouch(command(1, 'acquire'), () => true)).disposition).toBe('unobserved');
        expect(isNativeHostedTouchHeld(target)).toBe(true);
        replies = [reply(1, 'release', 'refused', 'none')];
        await applyNativeHostedParameterTouch(command(1, 'release'), () => true);
        expect(isNativeHostedTouchHeld(target)).toBe(false);
        expect(nativeLiveAutomationWriter.pendingRearm).toEqual({ provenAfterBatch: 2 });
    });

    it('retires an unobserved mask on activation replacement within the same session epoch', async () => {
        let current = true;
        replies = [reply(1, 'acquire', 'unobserved')];
        await applyNativeHostedParameterTouch(command(1, 'acquire'), () => current);
        expect(isNativeHostedTouchHeld(target)).toBe(true);
        current = false;
        expect(isNativeHostedTouchHeld(target)).toBe(false);
        expect(nativeLiveAutomationWriter.pendingRearm).toEqual({ provenAfterBatch: null });
    });

    it('keeps B owned across refused takeover and stale A finish, then releases B', async () => {
        replies = [reply(2, 'acquire', 'applied')];
        const acquired = await applyNativeHostedParameterTouch(command(2, 'acquire'), () => true);
        expect(acquired).toMatchObject({ disposition: 'applied', beat: 7, loopWraps: 2 });
        replies = [reply(1, 'acquire', 'refused', 'different')];
        await applyNativeHostedParameterTouch(command(1, 'acquire'), () => true);
        replies = [reply(1, 'release', 'refused', 'different')];
        await applyNativeHostedParameterTouch(command(1, 'release'), () => true);
        expect(isNativeHostedTouchHeld(target)).toBe(true);
        replies = [reply(2, 'write', 'applied')];
        expect((await applyNativeHostedParameterTouch(command(2, 'write'), () => true)).disposition).toBe('applied');
        replies = [reply(2, 'release', 'applied')];
        await applyNativeHostedParameterTouch(command(2, 'release'), () => true);
        expect(isNativeHostedTouchHeld(target)).toBe(false);
    });
});
