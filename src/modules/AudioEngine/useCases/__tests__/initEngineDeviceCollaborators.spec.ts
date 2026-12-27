import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { asAudioNode, createMockAudioContext, createMockAudioNode } from '#/helpers/__tests__/audioContext.mock';
import {
    getFaustModuleLatencyMs,
    isFaustModule as matchesFaustModule,
    setPluginBypass,
    setPluginParameter,
} from '#/modules/PluginHost/useCases';

import { composeWebAudioEngine } from '../../repositories/createWebAudioEngine';
import { captureDeviceParameterRuntimeWriteReceipt } from '../deviceControls/captureDeviceParameterRuntimeWriteReceipt';
import { applyParams } from '../deviceResolvers/applyParams';
import { createBuiltinDeviceNode } from '../deviceResolvers/createBuiltinDeviceNode';
import { createFaustDeviceNode } from '../deviceResolvers/createFaustDeviceNode';
import { readAudioEngine } from '../engineAccess/readAudioEngine';
import { engineDeviceCollaborators } from '../engineDeviceCollaborators';
import { initEngineDeviceCollaborators } from '../initEngineDeviceCollaborators';
import { externalLatencyRegistry } from '../latencyCompensation/compensation/externalLatencyRegistry';

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    getFaustModuleLatencyMs: vi.fn(() => 12),
    setPluginParameter: vi.fn(() => Promise.resolve()),
    setPluginBypass: vi.fn(() => Promise.resolve()),
}));

function engineWithOneControlledDevice() {
    const engine = composeWebAudioEngine(
        matchesFaustModule,
        createMockAudioContext() as unknown as AudioContext
    ).engine;
    const node = asAudioNode(createMockAudioNode('gain'));
    const setParam = vi.fn();
    engine.ensureTrackStrip('track-1').deviceNodes.push({
        deviceId: 'device-1',
        type: 'test-device',
        nodes: [node],
        inputNode: node,
        outputNode: node,
        controller: { setParam, setBypass: vi.fn(), destroy: vi.fn() },
    });
    return { engine, setParam };
}

describe('engine device collaborators', () => {
    beforeEach(() => {
        fillAudioEngineToken();
    });

    afterEach(() => {
        externalLatencyRegistry.clear();
        vi.restoreAllMocks();
    });

    it('hands the engine a collaborator for every AudioEngine operation', () => {
        expect(engineDeviceCollaborators).toEqual({
            createBuiltinDeviceNode,
            applyParams,
            captureParameterWriteReceipt: captureDeviceParameterRuntimeWriteReceipt,
            createFaustDeviceNode,
            getFaustModuleLatencyMs: expect.any(Function),
            setHostedPluginParameter: expect.any(Function),
            setHostedPluginBypass: expect.any(Function),
            reportLatency: expect.any(Function),
            clearReportedLatency: expect.any(Function),
        });
    });

    it('delegates Faust latency and hosted controls to PluginHost', async () => {
        expect(engineDeviceCollaborators.getFaustModuleLatencyMs('faust-test')).toBe(12);
        expect(getFaustModuleLatencyMs).toHaveBeenCalledWith('faust-test');
        const parameter = { instanceId: 'inst-1', paramId: 3, value: 0.5 };
        const bypass = { instanceId: 'inst-1', bypassed: true };
        await engineDeviceCollaborators.setHostedPluginParameter(parameter);
        await engineDeviceCollaborators.setHostedPluginBypass(bypass);
        expect(setPluginParameter).toHaveBeenCalledWith(parameter);
        expect(setPluginBypass).toHaveBeenCalledWith(bypass);
    });

    it('reports and clears latency through the registry and refreshes route delays', () => {
        const refresh = vi.spyOn(readAudioEngine(), 'refreshRouteDelays');
        engineDeviceCollaborators.reportLatency('device-1', 12);
        expect(externalLatencyRegistry.get('device-1')).toBe(12);
        expect(refresh).toHaveBeenCalledTimes(1);

        engineDeviceCollaborators.clearReportedLatency('device-1');
        expect(externalLatencyRegistry.has('device-1')).toBe(false);
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it('wires the registered engine with that bundle', () => {
        const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
        initEngineDeviceCollaborators();
        expect(wire).toHaveBeenCalledExactlyOnceWith(engineDeviceCollaborators);
    });

    it('still creates ordinary and external slots before wiring and after unwiring', () => {
        const { engine, internals } = composeWebAudioEngine(
            matchesFaustModule,
            createMockAudioContext() as unknown as AudioContext
        );
        engine.ensureTrackStrip('track-1');
        internals.addDeviceToStrip('track-1', 'eq-1', 'builtin-eq');
        internals.addDeviceToStrip('track-1', 'external-1', 'external-plugin');
        engine.setUseCaseDeviceCollaborators(engineDeviceCollaborators);
        engine.setUseCaseDeviceCollaborators(null);
        internals.addDeviceToStrip('track-1', 'external-2', 'external-plugin');
        expect(engine.ensureTrackStrip('track-1').deviceNodes.map((device) => device.deviceId)).toEqual([
            'eq-1',
            'external-1',
            'external-2',
        ]);
    });

    it('refuses a parameter write on an unwired engine instead of dropping its receipt', () => {
        const { engine, setParam } = engineWithOneControlledDevice();
        expect(() => engine.updateDeviceParam('track-1', 'device-1', 'gain', 0.5)).toThrow(
            'AudioEngine captureParameterWriteReceipt is not wired'
        );
        expect(setParam).not.toHaveBeenCalled();
    });

    it('writes through once the collaborators are wired, and refuses again when unwired', () => {
        const { engine, setParam } = engineWithOneControlledDevice();
        engine.setUseCaseDeviceCollaborators(engineDeviceCollaborators);
        engine.updateDeviceParam('track-1', 'device-1', 'gain', 0.5);
        expect(setParam).toHaveBeenCalledExactlyOnceWith('gain', 0.5);

        engine.setUseCaseDeviceCollaborators(null);
        expect(() => engine.updateDeviceParam('track-1', 'device-1', 'gain', 0.25)).toThrow('is not wired');
    });
});
