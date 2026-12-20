import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as InputMonitoringProjectAccessPort from '../inputMonitoringProjectAccess';

type Port = typeof InputMonitoringProjectAccessPort;
type ProjectAccess = InputMonitoringProjectAccessPort.InputMonitoringProjectAccess;

const REGISTRAR = 'initInputMonitoringProjectAccess() from #/app/initInputMonitoringProjectAccess';

function fakeAccess(rootIdentity: string, trackIds: readonly string[]): ProjectAccess & { listeners: (() => void)[] } {
    const listeners: (() => void)[] = [];
    return {
        listeners,
        captureRootIdentity: () => rootIdentity,
        hasTrack: (trackId) => trackIds.includes(trackId),
        readTrack: (trackId) => {
            if (!trackIds.includes(trackId)) {
                return null;
            }
            return { inputMonitoring: 'on', inputId: `${rootIdentity}-in`, kind: 'audio', armed: true };
        },
        subscribe: (listener) => {
            listeners.push(listener);
            return () => listeners.splice(listeners.indexOf(listener), 1);
        },
    };
}

let port: Port;

beforeEach(async () => {
    // Each case starts from a fresh, unfilled module instance.
    vi.resetModules();
    port = await import('../inputMonitoringProjectAccess');
});

describe('input monitoring project access port', () => {
    it.each([
        [
            'captureInputMonitoringProjectRootIdentity',
            (p: Port) => p.captureInputMonitoringProjectRootIdentity('admitCaller'),
        ],
        ['hasCommittedInputMonitoringTrack', (p: Port) => p.hasCommittedInputMonitoringTrack('track-1', 'admitCaller')],
        [
            'readCommittedInputMonitoringTrack',
            (p: Port) => p.readCommittedInputMonitoringTrack('track-1', 'admitCaller'),
        ],
        [
            'subscribeToInputMonitoringProjectChanges',
            (p: Port) => p.subscribeToInputMonitoringProjectChanges(() => undefined, 'admitCaller'),
        ],
    ])('%s throws naming its caller and registrar while unfilled', (_reader, read) => {
        expect(() => read(port)).toThrow(
            `admitCaller: input monitoring project access is not registered; call ${REGISTRAR} (bootstrap does this)`
        );
    });

    it('answers every read from the filled access', () => {
        const access = fakeAccess('root-a', ['track-1']);
        port.setInputMonitoringProjectAccess(access);
        const listener = vi.fn();

        expect(port.captureInputMonitoringProjectRootIdentity('caller')).toBe('root-a');
        expect(port.hasCommittedInputMonitoringTrack('track-1', 'caller')).toBe(true);
        expect(port.hasCommittedInputMonitoringTrack('track-2', 'caller')).toBe(false);
        expect(port.readCommittedInputMonitoringTrack('track-1', 'caller')).toEqual({
            inputMonitoring: 'on',
            inputId: 'root-a-in',
            kind: 'audio',
            armed: true,
        });
        expect(port.readCommittedInputMonitoringTrack('track-2', 'caller')).toBeNull();

        const unsubscribe = port.subscribeToInputMonitoringProjectChanges(listener, 'caller');
        for (const notify of access.listeners) {
            notify();
        }
        expect(listener).toHaveBeenCalledOnce();
        unsubscribe();
        expect(access.listeners).toEqual([]);
    });

    it('replaces an earlier fill with a later one', () => {
        const first = fakeAccess('root-a', ['track-1']);
        const second = fakeAccess('root-b', ['track-2']);
        port.setInputMonitoringProjectAccess(first);
        port.setInputMonitoringProjectAccess(second);

        expect(port.captureInputMonitoringProjectRootIdentity('caller')).toBe('root-b');
        expect(port.hasCommittedInputMonitoringTrack('track-1', 'caller')).toBe(false);
        expect(port.readCommittedInputMonitoringTrack('track-2', 'caller')?.inputId).toBe('root-b-in');
        port.subscribeToInputMonitoringProjectChanges(() => undefined, 'caller');
        expect(first.listeners).toEqual([]);
        expect(second.listeners).toHaveLength(1);
    });
});
