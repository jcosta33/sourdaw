/**
 * Shared WASM device descriptor contracts: the create-dependency surface, the
 * live runtime facts builders, the loading placeholder and the readiness wait
 * every descriptor's async load settles through.
 */

import { logger } from '#/infra/logger/appLogger';

import { type BuiltinDeviceNode } from '../models/AudioEngineState';
import { type DeviceRuntimeLiveFacts } from '../models/BuiltinDeviceRuntime';
import { type WasmDeviceRuntimeCollaborators } from '../models/EngineDeviceCollaborators';

import type { DeviceContentLoadOutcome } from './deviceReadinessDiagnostics';

export type WasmDeviceCreateDeps = {
    context: AudioContext;
    trackId?: string;
    deviceId: string;
    deviceType: string;
    parameterIds?: readonly string[];
    transportSAB?: SharedArrayBuffer;
    /** Faust builds and latency reports, which the engine's owner supplies. */
    collaborators: WasmDeviceRuntimeCollaborators;
    isCurrent?: () => boolean;
    signal?: AbortSignal;
    /** Returns false when the owner rejected and destroyed a stale loaded node. */
    onLoaded: (finalDn: BuiltinDeviceNode) => boolean | void;
    onContentLoadSettled?: (outcome: DeviceContentLoadOutcome) => void;
    onContentProgress?: (epoch: number, progress: number | { type: 'activity' }) => void;
    /** Replace a terminally failed loaded node in the owning graph slot. */
    onRuntimeFailure?: (failedDn: BuiltinDeviceNode, replacementDn: BuiltinDeviceNode) => boolean;
    /** Request one fresh generation after the failed runtime has been retired. */
    onRuntimeRecovery?: (replacementDn: BuiltinDeviceNode) => void;
};

export type WasmDeviceDescriptor = {
    requiresContent: boolean;
    matches(deviceType: string, isFaustModule: (deviceType: string) => boolean): boolean;
    runtime: DeviceRuntimeLiveFacts;
    create(deps: WasmDeviceCreateDeps): {
        placeholder: BuiltinDeviceNode;
        loadPromise: Promise<void>;
    };
};

export function effectRuntime(latency: DeviceRuntimeLiveFacts['latency']): DeviceRuntimeLiveFacts {
    return {
        source: 'AudioEngine.wasmDeviceRegistry',
        ports: {
            inputs: 1,
            outputs: 1,
            channelsPerPort: 2,
            externalInputs: 0,
            sidechainRouting: 'not-applicable',
        },
        notes: { availability: 'unavailable' },
        latency,
    };
}

export function noteSourceRuntime(outputs: number = 1): DeviceRuntimeLiveFacts {
    return {
        source: 'AudioEngine.wasmDeviceRegistry',
        ports: {
            inputs: 0,
            outputs,
            channelsPerPort: 2,
            externalInputs: 0,
            sidechainRouting: 'not-applicable',
        },
        notes: { availability: 'supported' },
        latency: { kind: 'pdc-default-zero' },
    };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

export function loadingBypassNode(context: AudioContext, deviceId: string, deviceType: string): BuiltinDeviceNode {
    const node = context.createGain();
    return { deviceId, type: deviceType, nodes: [node], inputNode: node, outputNode: node };
}

export function isAbortedLoadError(signal: AbortSignal | undefined, error: unknown): boolean {
    if (!signal?.aborted) {
        return false;
    }
    if (error === signal.reason) {
        return true;
    }
    return (error instanceof Error || error instanceof DOMException) && error.name === 'AbortError';
}

export function handleDeviceLoadFailure(deviceType: string, signal: AbortSignal | undefined, error: unknown): void {
    if (isAbortedLoadError(signal, error)) {
        return;
    }
    logger.warn(`[WebAudioEngine] ${deviceType} failed: ${String(error)}`);
}

type WaitForDeviceReadyInput = {
    deviceType: string;
    result: { destroy: () => void; ready: Promise<Record<string, unknown>> };
    signal?: AbortSignal;
};

export async function waitForDeviceReady(input: WaitForDeviceReadyInput): Promise<Record<string, unknown> | null> {
    const { deviceType, result, signal } = input;
    let disposed = false;
    const disposeResult = (): void => {
        if (disposed) {
            return;
        }
        disposed = true;
        try {
            result.destroy();
        } catch (cleanupError) {
            logger.warn(`[WebAudioEngine] ${deviceType} readiness cleanup failed: ${String(cleanupError)}`);
        }
    };

    if (signal?.aborted) {
        disposeResult();
        return null;
    }

    let resolveAbort: () => void = () => {};
    const aborted = new Promise<null>((resolve) => {
        resolveAbort = () => resolve(null);
    });
    const handleAbort = (): void => {
        resolveAbort();
        disposeResult();
    };
    signal?.addEventListener('abort', handleAbort, { once: true });

    try {
        const readyData = await Promise.race([result.ready, aborted]);
        if (signal?.aborted) {
            return null;
        }
        return readyData;
    } catch (error) {
        disposeResult();
        if (signal?.aborted) {
            return null;
        }
        throw error;
    } finally {
        signal?.removeEventListener('abort', handleAbort);
    }
}
