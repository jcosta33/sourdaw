import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { onPluginServiceChanged } from '../../../repositories/pluginBridge/onPluginServiceChanged';
import { type PluginServiceChange } from '../../../repositories/pluginBridge/types';
import {
    defaultExternalPluginActivationState,
    externalPluginActivationStore,
    type ExternalPluginActivationStatus,
} from '../../../stores/externalPluginActivationStore';
import { clearLoadedExternalPlugins } from '../clearLoadedExternalPlugins';
import { forgetPluginInstance } from '../forgetPluginInstance';
import {
    loadedExternalInstancePluginIds,
    loadedExternalInstancePluginNames,
    loadedExternalInstances,
} from '../loadedExternalInstances';
import { watchExternalPluginService } from '../watchExternalPluginService';

vi.mock('../../../repositories/pluginBridge/onPluginServiceChanged', () => ({
    onPluginServiceChanged: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const REASON = 'it refused to start processing; its blocks pass through unprocessed';
const MESSAGE = `Out of service: ${REASON}.`;

/** The watcher holds one process-wide subscription, so it is started once and its handler kept. */
let push: (change: PluginServiceChange) => void = () => {};
let subscribeCalls = 0;

function slot(instanceId: string): ExternalPluginActivationStatus | undefined {
    return externalPluginActivationStore.value?.byInstanceId[instanceId];
}

function setSlot(instanceId: string, entry: ExternalPluginActivationStatus): void {
    externalPluginActivationStore.set({ byInstanceId: { [instanceId]: entry } });
}

function loadInstance(instanceId: string): void {
    loadedExternalInstances.add(instanceId);
    loadedExternalInstancePluginIds.set(instanceId, 'vendor.reverb');
    loadedExternalInstancePluginNames.set(instanceId, 'Hall Reverb');
    setSlot(instanceId, { status: 'active' });
}

describe('watchExternalPluginService', () => {
    beforeAll(() => {
        vi.mocked(onPluginServiceChanged).mockImplementation((handler) => {
            push = handler;
            return Promise.resolve(() => {});
        });
        watchExternalPluginService();
        watchExternalPluginService();
        subscribeCalls = vi.mocked(onPluginServiceChanged).mock.calls.length;
    });

    beforeEach(() => {
        vi.mocked(notifyUser).mockClear();
        for (const instanceId of [...loadedExternalInstances]) {
            forgetPluginInstance(instanceId);
        }
        externalPluginActivationStore.set(defaultExternalPluginActivationState);
    });

    it('keeps one subscription however many activations ask for it', () => {
        expect(subscribeCalls).toBe(1);
    });

    it('matches the shared Rust PROCESSING_START_REFUSED_REASON constant used by CLAP and VST3', () => {
        const traits = readFileSync(resolve(process.cwd(), 'crates/daw-plugin-host/src/traits.rs'), 'utf8');
        const clapRoot = resolve(process.cwd(), 'crates/daw-plugin-host/src/clap_wrapper');
        const clap = [
            readFileSync(resolve(process.cwd(), 'crates/daw-plugin-host/src/clap_wrapper.rs'), 'utf8'),
            ...readdirSync(clapRoot, { withFileTypes: true })
                .filter((entry) => entry.isFile() && entry.name.endsWith('.rs') && entry.name !== 'tests.rs')
                .map((entry) => readFileSync(join(clapRoot, entry.name), 'utf8')),
        ].join('\n');
        const vst3 = readFileSync(
            resolve(process.cwd(), 'crates/daw-plugin-host/src/vst3_wrapper/wrapper/refusal.rs'),
            'utf8'
        );
        const match = /pub const PROCESSING_START_REFUSED_REASON:\s*&str\s*=\s*"([^"]+)";/.exec(traits);

        expect(match?.[1]).toBe(REASON);
        expect(clap).toContain('PROCESSING_START_REFUSED_REASON');
        expect(vst3).toContain('PROCESSING_START_REFUSED_REASON');
    });

    /// 'active' with a message is the slot's degraded rendering, which keeps the
    /// editor openable; 'error' would hide the editor the musician needs to undo
    /// the parameter that caused it.
    it('shows an instance out of service as an active slot carrying the reason, and tells the user', () => {
        loadInstance('inst-1');

        push({ instance_id: 'inst-1', out_of_service_reason: REASON });

        expect(slot('inst-1')).toEqual({ status: 'active', message: MESSAGE });
        expect(notifyUser).toHaveBeenCalledWith(`Hall Reverb: ${MESSAGE}`, 'warning');
    });

    it('does not call a plugin with no device name by its id', () => {
        loadInstance('inst-1');
        loadedExternalInstancePluginNames.delete('inst-1');

        push({ instance_id: 'inst-1', out_of_service_reason: REASON });

        expect(notifyUser).toHaveBeenCalledWith(`A plugin: ${MESSAGE}`, 'warning');
    });

    it('clears the slot when the instance is back in service', () => {
        loadInstance('inst-1');
        push({ instance_id: 'inst-1', out_of_service_reason: REASON });

        push({ instance_id: 'inst-1', out_of_service_reason: null });

        expect(slot('inst-1')).toEqual({ status: 'active' });
    });

    /// Another writer's entry (a failed restore, an unresponsive plugin) is not
    /// this watcher's to reset.
    it('leaves a slot something else rewrote when the instance comes back', () => {
        loadInstance('inst-1');
        push({ instance_id: 'inst-1', out_of_service_reason: REASON });
        setSlot('inst-1', { status: 'error', message: 'stopped responding' });

        push({ instance_id: 'inst-1', out_of_service_reason: null });

        expect(slot('inst-1')).toEqual({ status: 'error', message: 'stopped responding' });
    });

    it('leaves an active slot another writer gave a different message when the instance comes back', () => {
        loadInstance('inst-1');
        push({ instance_id: 'inst-1', out_of_service_reason: REASON });
        setSlot('inst-1', { status: 'active', message: 'other' });

        push({ instance_id: 'inst-1', out_of_service_reason: null });

        expect(slot('inst-1')).toEqual({ status: 'active', message: 'other' });
    });

    it('does not turn a failed restore into an active slot when the host takes the instance out of service', () => {
        loadInstance('inst-1');
        setSlot('inst-1', { status: 'error', message: 'rejected its chunk' });

        push({ instance_id: 'inst-1', out_of_service_reason: REASON });

        expect(slot('inst-1')).toEqual({ status: 'error', message: 'rejected its chunk' });
    });

    it('keeps the no-engine note when out of service is reported, and when the instance comes back', () => {
        loadInstance('inst-1');
        setSlot('inst-1', { status: 'active', message: 'no engine yet' });

        push({ instance_id: 'inst-1', out_of_service_reason: REASON });
        expect(slot('inst-1')).toEqual({ status: 'active', message: 'no engine yet' });

        push({ instance_id: 'inst-1', out_of_service_reason: null });
        expect(slot('inst-1')).toEqual({ status: 'active', message: 'no engine yet' });
    });

    it('ignores a change for an instance that is not loaded', () => {
        push({ instance_id: 'ghost', out_of_service_reason: REASON });

        expect(slot('ghost')).toBeUndefined();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    /// The graph generation's own clear drops the remembered message too, so an
    /// instance id the next generation reuses is not cleared by a stale memory.
    it('forgets the remembered message when the runtime is cleared', () => {
        loadInstance('inst-1');
        push({ instance_id: 'inst-1', out_of_service_reason: REASON });

        clearLoadedExternalPlugins();
        loadInstance('inst-1');
        setSlot('inst-1', { status: 'active', message: MESSAGE });
        push({ instance_id: 'inst-1', out_of_service_reason: null });

        expect(slot('inst-1')).toEqual({ status: 'active', message: MESSAGE });
    });

    /// A reused instance id must not inherit the message of the instance that
    /// held it before: a slot that happens to carry the same text is not cleared.
    it('forgets the remembered message when the instance is unloaded', () => {
        loadInstance('inst-1');
        push({ instance_id: 'inst-1', out_of_service_reason: REASON });

        forgetPluginInstance('inst-1');
        loadInstance('inst-1');
        setSlot('inst-1', { status: 'active', message: MESSAGE });
        push({ instance_id: 'inst-1', out_of_service_reason: null });

        expect(slot('inst-1')).toEqual({ status: 'active', message: MESSAGE });
    });
});
