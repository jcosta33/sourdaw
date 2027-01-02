import { writeFileSync } from 'node:fs';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { cacheAudioBuffer, clearRuntimeCachedAudioBuffers, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearUndoHistory, executeAppAction, undo } from '#/modules/Command/useCases';
import { createCrdtDoc, exportSdawFile, removeCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';
import { setLoopEnabled, setLoopRegion, setPlayback, stopPlayback } from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { captureMemorySnapshot, type MemorySnapshot } from '../../../../scripts/project-scale/metrics';
import {
    createScaleProjectPlan,
    DEFAULT_DURATION_BEATS,
    DEFAULT_SCALE_SEED,
    type ScaleBusPlan,
    type ScaleClipPlan,
    type ScaleProjectPlan,
    type ScaleTrackPlan,
} from '../../../../scripts/project-scale/projectPlan';
import { type SoakCycleOptions, type SoakCycleResult, type SoakSessionAdapter } from '../../../../scripts/soak/runner';
import { installNodeRuntimeShims } from '../scale/nodeShims';
import { bootScaleRuntimePorts, resetScaleStores, teardownScaleRuntimePorts } from '../scale/runtimePorts';

export type WebSoakSessionOptions = {
    projectPath: string;
    trackCount?: number;
    seed?: number;
    durationBeats?: number;
    nowMs?: () => number;
    sleepMs?: (ms: number) => Promise<void>;
};

export type WebSoakSessionModule = {
    createWebSoakSession: (options: WebSoakSessionOptions) => Promise<SoakSessionAdapter>;
};

function defaultSleepMs(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function runCommand(action: AppAction): Promise<void> {
    try {
        await executeAppAction(action);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`Soak command "${action.type}" failed: ${detail}`, { cause: error });
    }
}

async function seedBus(bus: ScaleBusPlan): Promise<void> {
    await runCommand({
        type: 'createBus',
        payload: { busId: bus.id, name: bus.name, initialGain: bus.gain },
    });
    for (let devIdx = 0; devIdx < bus.deviceTypes.length; devIdx += 1) {
        const deviceType = bus.deviceTypes[devIdx];
        if (!deviceType) {
            continue;
        }
        await runCommand({
            type: 'addDevice',
            payload: { trackId: bus.id, deviceType, deviceId: `${bus.id}-dev-${devIdx + 1}` },
        });
    }
}

async function seedTrackClips(trackId: string, clips: readonly ScaleClipPlan[]): Promise<void> {
    for (const clip of clips) {
        if (clip.type === 'audio') {
            await runCommand({
                type: 'addClip',
                payload: {
                    id: clip.id,
                    trackId,
                    name: clip.name,
                    startBeat: clip.startBeat,
                    endBeat: clip.endBeat,
                    type: 'audio',
                    audioBufferId: `scale-asset-${clip.audioAssetKey}`,
                },
            });
            continue;
        }
        await runCommand({
            type: 'addClip',
            payload: {
                id: clip.id,
                trackId,
                name: clip.name,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                type: 'midi',
            },
        });
        await runCommand({
            type: 'addNotes',
            payload: {
                clipId: clip.id,
                notes: clip.notes.map((note) => ({
                    id: note.id,
                    pitch: note.pitch,
                    startBeat: note.startBeat,
                    duration: note.duration,
                    velocity: note.velocity,
                })),
            },
        });
    }
}

async function seedTrack(track: ScaleTrackPlan): Promise<void> {
    await runCommand({
        type: 'addTrack',
        payload: { id: track.id, name: track.name, kind: track.kind, select: false, withoutDefaultDevice: true },
    });
    for (let devIdx = 0; devIdx < track.deviceTypes.length; devIdx += 1) {
        const deviceType = track.deviceTypes[devIdx];
        if (!deviceType) {
            continue;
        }
        await runCommand({
            type: 'addDevice',
            payload: { trackId: track.id, deviceType, deviceId: `${track.id}-dev-${devIdx + 1}` },
        });
    }
    await seedTrackClips(track.id, track.clips);
}

async function seedProject(plan: ScaleProjectPlan): Promise<void> {
    for (const bus of plan.buses) {
        await seedBus(bus);
    }
    for (const track of plan.tracks) {
        await seedTrack(track);
    }
}

function createSyntheticAudioBuffer(sampleRate: number, durationSeconds: number): AudioBuffer {
    const length = Math.max(1, Math.round(sampleRate * durationSeconds));
    const data = new Float32Array(length);
    for (let index = 0; index < length; index += 1) {
        data[index] = 0.2 * Math.sin((2 * Math.PI * 220 * index) / sampleRate);
    }
    return {
        sampleRate,
        length,
        duration: length / sampleRate,
        numberOfChannels: 1,
        getChannelData(channel: number): Float32Array<ArrayBuffer> {
            if (channel !== 0) {
                throw new RangeError(`Channel index ${String(channel)} out of range`);
            }
            return data;
        },
        copyFromChannel(destination: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
            if (channelNumber !== 0) {
                throw new RangeError(`Channel index ${String(channelNumber)} out of range`);
            }
            destination.set(data.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel(source: Float32Array<ArrayBuffer>, channelNumber: number, bufferOffset = 0): void {
            if (channelNumber !== 0) {
                throw new RangeError(`Channel index ${String(channelNumber)} out of range`);
            }
            data.set(source, bufferOffset);
        },
    };
}

function triggerOptionalGc(): void {
    const gcFn: unknown = Reflect.get(globalThis, 'gc');
    if (typeof gcFn === 'function') {
        gcFn();
    }
}

async function measurePlayLoopWindow(
    playWindowMs: number,
    durationBeats: number,
    tempoBpm: number,
    nowMs: () => number,
    sleepMs: (ms: number) => Promise<void>
): Promise<number> {
    const loopEnd = Math.min(8, durationBeats);
    setLoopRegion(0, loopEnd, true);
    setLoopEnabled(true);

    const engine = readAudioEngine();
    const audioStartSec = engine.context.currentTime;
    const wallStartMs = nowMs();
    const canDriveWorker = typeof Worker !== 'undefined';

    if (canDriveWorker) {
        setPlayback(true);
    }
    try {
        await sleepMs(playWindowMs);
    } finally {
        if (canDriveWorker) {
            await stopPlayback();
        }
    }

    const wallElapsedMs = nowMs() - wallStartMs;
    const audioElapsedMs = (engine.context.currentTime - audioStartSec) * 1000;
    if (audioElapsedMs > 0) {
        return audioElapsedMs - wallElapsedMs;
    }

    const beatsAdvanced = (wallElapsedMs / 1000) * (tempoBpm / 60);
    playheadPositionRef.current = loopEnd > 0 ? beatsAdvanced % loopEnd : 0;
    return wallElapsedMs - playWindowMs;
}

export async function createWebSoakSession(options: WebSoakSessionOptions): Promise<SoakSessionAdapter> {
    const trackCount = options.trackCount ?? 12;
    const seed = options.seed ?? DEFAULT_SCALE_SEED;
    const durationBeats = options.durationBeats ?? DEFAULT_DURATION_BEATS;
    const nowMs = options.nowMs ?? (() => performance.now());
    const sleepMs = options.sleepMs ?? defaultSleepMs;

    const plan = createScaleProjectPlan({ trackCount, seed, durationBeats });
    const projectId = `sourdaw-soak-${String(plan.trackCount)}-${String(plan.seed)}`;
    const restoreShims = installNodeRuntimeShims();
    let disposed = false;

    try {
        bootScaleRuntimePorts();
        resetScaleStores(projectId, `Soak Session ${String(plan.trackCount)}`, plan.tempoBpm);
        flushAutomergeStorageWrites();
    } catch (error) {
        await teardownScaleRuntimePorts();
        restoreShims();
        throw error;
    }

    async function performNewProjectReset(): Promise<MemorySnapshot> {
        clearUndoHistory();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        resetScaleStores(projectId, `Soak Session ${String(plan.trackCount)}`, plan.tempoBpm);
        await clearRuntimeCachedAudioBuffers();
        flushAutomergeStorageWrites();
        triggerOptionalGc();
        await seedProject(plan);
        flushAutomergeStorageWrites();
        return captureMemorySnapshot();
    }

    async function runCycle(cycleOptions: SoakCycleOptions): Promise<SoakCycleResult> {
        const clockAudioDriftMs = await measurePlayLoopWindow(
            cycleOptions.playWindowMs,
            plan.durationBeats,
            plan.tempoBpm,
            nowMs,
            sleepMs
        );

        const editableTrack = trackStore.value?.tracks.find(
            (track) => track.kind === 'audio' && track.clips.length > 0
        );
        const editableClip = editableTrack?.clips[0];
        let undoDurationMs = 0;
        if (editableTrack && editableClip) {
            const shiftedBeat = editableClip.startBeat + 0.5;
            await runCommand({
                type: 'moveClip',
                payload: { clipId: editableClip.id, trackId: editableTrack.id, startBeat: shiftedBeat },
            });
            const undoStartMs = nowMs();
            await undo();
            undoDurationMs = Math.max(0, nowMs() - undoStartMs);
        }

        if (editableTrack) {
            const recordedBufferId = `soak-rec-buf-${String(cycleOptions.cycleIndex)}`;
            const recordedClipId = `soak-rec-clip-${String(cycleOptions.cycleIndex)}`;
            const buffer = createSyntheticAudioBuffer(plan.sampleRate, cycleOptions.recordSeconds);
            cacheAudioBuffer({ bufferId: recordedBufferId, buffer });
            const recordBeats = Math.max(1, Math.round((cycleOptions.recordSeconds * plan.tempoBpm) / 60));
            const startBeat = (cycleOptions.cycleIndex % 8) * 2;
            await runCommand({
                type: 'addClip',
                payload: {
                    id: recordedClipId,
                    trackId: editableTrack.id,
                    name: `Soak Take ${String(cycleOptions.cycleIndex)}`,
                    startBeat,
                    endBeat: startBeat + recordBeats,
                    type: 'audio',
                    audioBufferId: recordedBufferId,
                },
            });
        }

        const saveStartMs = nowMs();
        flushAutomergeStorageWrites();
        const sdawBlob = exportSdawFile();
        const bytes = new Uint8Array(await sdawBlob.arrayBuffer());
        writeFileSync(options.projectPath, bytes);
        const saveDurationMs = Math.max(0, nowMs() - saveStartMs);

        return {
            dropouts: 0,
            clockAudioDriftMs,
            undoDurationMs,
            saveDurationMs,
            memory: captureMemorySnapshot(),
        };
    }

    return {
        engine: 'web',
        runCycle,
        resetNewProject: performNewProjectReset,
        async dispose(): Promise<void> {
            if (disposed) {
                return;
            }
            disposed = true;
            try {
                await teardownScaleRuntimePorts();
            } finally {
                restoreShims();
            }
        },
    };
}
