import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('stretched loop keeps source timing through crossfade, history and reopen', async ({ page }) => {
    test.setTimeout(150000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const result = await page.evaluate(async () => {
        const { executeAppAction, undo, redo } = await import('/src/modules/Command/useCases/index.ts');
        const { cacheAudioBuffer, clearCachedAudioBuffers, renderOffline } =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const { audioBufferCache } = await import('/src/modules/AudioEngine/stores/index.ts');
        const trackId = crypto.randomUUID();
        const clipAId = crypto.randomUUID();
        const clipBId = crypto.randomUUID();
        await executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await executeAppAction({ type: 'addTrack', payload: { id: trackId, name: 'Probe', kind: 'audio' } });
        const silent = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        const source = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        for (const frame of [36000, 60000, 84000]) {
            source.getChannelData(0)[frame] = 1;
        }
        const silentId = cacheAudioBuffer({ buffer: silent });
        const sourceId = cacheAudioBuffer({ buffer: source });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: clipAId,
                trackId,
                name: 'A',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                audioBufferId: silentId,
            },
        });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: clipBId,
                trackId,
                name: 'B',
                startBeat: 4,
                endBeat: 12,
                type: 'audio',
                audioBufferId: sourceId,
                audioOffsetBeats: 0.5,
            },
        });
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: clipBId, mode: 'repitch' } });
        await executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: clipBId, ratio: 2 } });
        await executeAppAction({ type: 'setClipLoop', payload: { clipId: clipBId, enabled: true } });
        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: clipBId, loopLength: 4 } });
        await executeAppAction({ type: 'trimClipEnd', payload: { clipId: clipBId, newEndBeat: 12 } });
        async function capture() {
            const clips = structuredClone(trackStore.value!.tracks.find((track) => track.id === trackId)!.clips);
            const warnings: string[] = [];
            const audio = await renderOffline({
                durationBeats: 12,
                sampleRate: 48000,
                tailSeconds: 0,
                onWarning: (message: string) => warnings.push(message),
            });
            const data = audio.getChannelData(0);
            const frames: number[] = [];
            for (let i = 102000; i < data.length; i++) {
                if (Math.abs(data[i]) > 0.1 && (i === 0 || Math.abs(data[i - 1]) <= 0.1)) {
                    frames.push(i);
                }
            }
            const buffer = audioBufferCache.get(clips.find((clip) => clip.id === clipBId)!.audioBufferId!);
            if (!buffer) {
                throw new Error('B source unavailable');
            }
            const sourceSamples = [36000, 60000, 84000].map((frame) => buffer.getChannelData(0)[frame]);
            return { clips, frames, warnings, sourceSamples };
        }
        const before = await capture();
        await executeAppAction({
            type: 'crossfadeClips',
            payload: { clipAId, clipBId, durationBeats: 1 },
        });
        const after = await capture();
        const undone = await undo();
        const undoState = await capture();
        await redo();
        const redoState = await capture();
        const { saveProject, loadRecentProject, getProjectSnapshotKey } =
            await import('/src/modules/Project/useCases/index.ts');
        const { projectStore } = await import('/src/modules/Project/stores/index.ts');
        const createdAt = projectStore.value?.createdAt;
        if (createdAt === undefined) {
            throw new Error('Project identity unavailable');
        }
        const saved = await saveProject();
        if (saved) {
            clearCachedAudioBuffers();
        }
        const cacheCleared = audioBufferCache.get(sourceId) === undefined;
        let loaded = 'not-attempted';
        if (saved) {
            loaded = await loadRecentProject(getProjectSnapshotKey(createdAt), { requireDurable: true });
        }
        const reopened = await capture();
        return { undone, before, after, undoState, redoState, saved, loaded, reopened, cacheCleared };
    });
    expect(result.before.clips[1]).toMatchObject({
        startBeat: 4,
        endBeat: 12,
        audioOffsetBeats: 0.5,
        loopOriginBeat: 4,
    });
    expect(result.before.clips[1]?.audioOffsetSeconds).toBeUndefined();
    expect(result.after.clips[0]).toMatchObject({ endBeat: 4.5, fadeOutBeats: 0.75 });
    expect(result.after.clips[1]).toMatchObject({ startBeat: 3.75, fadeInBeats: 0.75, loopOriginBeat: 4 });
    expect(result.undoState.clips[1]?.audioOffsetSeconds).toBeUndefined();
    expect(result.redoState.clips).toEqual(result.after.clips);
    expect(result.reopened.clips).toEqual(result.after.clips);
    for (const stage of [result.before, result.after, result.undoState, result.redoState, result.reopened]) {
        expect(stage.warnings).toEqual([]);
    }
    expect(result.before.frames).toEqual([108000, 120000, 132000, 204000, 216000, 228000]);
    expect(result.after.frames).toEqual(result.before.frames);
    expect(result.undoState.frames).toEqual(result.before.frames);
    expect(result.redoState.frames).toEqual(result.before.frames);
    expect(result.undone.headConsumed).toBe(true);
    expect(result.saved).toBe(true);
    expect(result.loaded).toBe('committed');
    expect(result.cacheCleared).toBe(true);
    expect(result.reopened.frames).toEqual(result.before.frames);
    expect(result.reopened.sourceSamples).toEqual([1, 1, 1]);
});

test('reversed audio retains its markers when a crossfade reaches beat zero', async ({ page }) => {
    test.setTimeout(150000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const result = await page.evaluate(async () => {
        const { executeAppAction, undo, redo } = await import('/src/modules/Command/useCases/index.ts');
        const { cacheAudioBuffer, renderOffline } = await import('/src/modules/AudioEngine/useCases/index.ts');
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const { audioBufferCache } = await import('/src/modules/AudioEngine/stores/index.ts');
        const trackId = crypto.randomUUID();
        const clipAId = crypto.randomUUID();
        const clipBId = crypto.randomUUID();
        await executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await executeAppAction({ type: 'addTrack', payload: { id: trackId, name: 'Reverse probe', kind: 'audio' } });
        const silent = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        const source = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        const reversedFrames = [148800, 163200, 172800];
        const values = [0.3, 0.6, 0.9];
        for (let i = 0; i < reversedFrames.length; i++) {
            source.getChannelData(0)[source.length - 1 - reversedFrames[i]] = values[i];
        }
        const silentId = cacheAudioBuffer({ buffer: silent });
        const sourceId = cacheAudioBuffer({ buffer: source });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: clipAId,
                trackId,
                name: 'A',
                startBeat: 0,
                endBeat: 0.25,
                type: 'audio',
                audioBufferId: silentId,
            },
        });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: clipBId,
                trackId,
                name: 'B',
                startBeat: 0.25,
                endBeat: 2.25,
                type: 'audio',
                audioBufferId: sourceId,
                audioOffsetBeats: 0.5,
            },
        });
        await executeAppAction({ type: 'reverseClip', payload: { clipId: clipBId } });
        const clips = () => structuredClone(trackStore.value!.tracks.find((track) => track.id === trackId)!.clips);
        const reversed = clips()[1];
        const reversedBuffer = audioBufferCache.get(reversed.audioBufferId!);
        if (!reversedBuffer) {
            throw new Error('Reversed buffer missing');
        }
        const reversedMarkers = reversedFrames.map((frame) => reversedBuffer.getChannelData(0)[frame]);
        async function capture() {
            const state = clips();
            const warnings: string[] = [];
            const audio = await renderOffline({
                durationBeats: 2.25,
                sampleRate: 48000,
                tailSeconds: 0,
                onWarning: (message: string) => warnings.push(message),
            });
            const data = audio.getChannelData(0);
            const markers: { frame: number; value: number }[] = [];
            for (let i = 18001; i < data.length; i++) {
                if (Math.abs(data[i]) > 0.1 && Math.abs(data[i - 1]) <= 0.1) {
                    markers.push({ frame: i, value: data[i] });
                }
            }
            return { clips: state, markers, warnings };
        }
        const before = await capture();
        await executeAppAction({
            type: 'crossfadeClips',
            payload: { clipAId, clipBId, durationBeats: 1 },
        });
        const after = await capture();
        const undone = await undo();
        const undoState = await capture();
        await redo();
        const redoState = await capture();
        return { sourceId, reversed, reversedMarkers, before, after, undone, undoState, redoState };
    });
    expect(result.reversed.audioBufferId).not.toBe(result.sourceId);
    for (const [index, value] of [0.3, 0.6, 0.9].entries()) {
        expect(result.reversedMarkers[index]).toBeCloseTo(value, 6);
    }
    expect(result.before.clips[1]).toMatchObject({ startBeat: 0.25, endBeat: 2.25 });
    expect(result.after.clips[1]).toMatchObject({ startBeat: 0 });
    expect(result.after.clips[0]).toMatchObject({ endBeat: 0.75 });
    expect(result.before.markers.map((marker) => marker.frame)).toEqual([22800, 37200, 46800]);
    expect(result.after.markers).toEqual(result.before.markers);
    expect(result.undoState.markers).toEqual(result.before.markers);
    expect(result.redoState.markers).toEqual(result.before.markers);
    expect(result.undone.headConsumed).toBe(true);
    for (const stage of [result.before, result.after, result.undoState, result.redoState]) {
        expect(stage.warnings).toEqual([]);
    }
});

test('a sustained stretched crossfade retains its drawn attack', async ({ page }) => {
    test.setTimeout(150000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const result = await page.evaluate(async () => {
        const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
        const { cacheAudioBuffer, renderOffline } = await import('/src/modules/AudioEngine/useCases/index.ts');
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const trackId = crypto.randomUUID();
        const clipAId = crypto.randomUUID();
        const clipBId = crypto.randomUUID();
        await executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await executeAppAction({ type: 'addTrack', payload: { id: trackId, name: 'Sustained fade', kind: 'audio' } });
        const silence = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        const sustained = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        sustained.getChannelData(0).fill(0.5);
        const silentId = cacheAudioBuffer({ buffer: silence });
        const sourceId = cacheAudioBuffer({ buffer: sustained });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: clipAId,
                trackId,
                name: 'A',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                audioBufferId: silentId,
            },
        });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: clipBId,
                trackId,
                name: 'B',
                startBeat: 4,
                endBeat: 12,
                type: 'audio',
                audioBufferId: sourceId,
                audioOffsetBeats: 0.5,
            },
        });
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: clipBId, mode: 'repitch' } });
        await executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: clipBId, ratio: 2 } });
        await executeAppAction({ type: 'setClipLoop', payload: { clipId: clipBId, enabled: true } });
        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: clipBId, loopLength: 4 } });
        await executeAppAction({ type: 'trimClipEnd', payload: { clipId: clipBId, newEndBeat: 12 } });
        await executeAppAction({ type: 'crossfadeClips', payload: { clipAId, clipBId, durationBeats: 1 } });
        const clip = structuredClone(trackStore.value!.tracks.find((track) => track.id === trackId)!.clips[1]);
        const warnings: string[] = [];
        const audio = await renderOffline({
            durationBeats: 12,
            sampleRate: 48000,
            tailSeconds: 0,
            onWarning: (message: string) => warnings.push(message),
        });
        const data = audio.getChannelData(0);
        return { clip, samples: [3.875, 4.125, 4.375, 5].map((beat) => data[Math.round(beat * 24000)]), warnings };
    });
    expect(result.clip).toMatchObject({ startBeat: 3.75, fadeInBeats: 0.75 });
    expect(result.warnings).toEqual([]);
    const plateau = result.samples[3];
    expect(plateau).toBeGreaterThan(0.1);
    expect(result.samples[0] / plateau).toBeCloseTo(1 / 6, 3);
    expect(result.samples[1] / plateau).toBeCloseTo(1 / 2, 3);
    expect(result.samples[2] / plateau).toBeCloseTo(5 / 6, 3);
});

test('a genuine source reset remains audible across the first attack', async ({ page }) => {
    test.setTimeout(150000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const result = await page.evaluate(async () => {
        const { executeAppAction } = await import('/src/modules/Command/useCases/index.ts');
        const { addClip } = await import('/src/modules/Arrangement/useCases/index.ts');
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const { cacheAudioBuffer, renderOffline } = await import('/src/modules/AudioEngine/useCases/index.ts');
        const trackId = crypto.randomUUID();
        const clipId = crypto.randomUUID();
        await executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await executeAppAction({ type: 'addTrack', payload: { id: trackId, name: 'Reset', kind: 'audio' } });
        const source = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        source.getChannelData(0).fill(0.25, 0, 24000);
        source.getChannelData(0).fill(0.75, 24000);
        const sourceId = cacheAudioBuffer({ buffer: source });
        const admitted = addClip({
            id: clipId,
            trackId,
            name: 'Reset',
            startBeat: 3.75,
            endBeat: 8,
            type: 'audio',
            audioBufferId: sourceId,
            stretchMode: 'repitch',
            stretchRatio: 2,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 4,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: 0.25,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 4,
            fadeInBeats: 0.75,
        });
        const actual = trackStore.value?.tracks
            .find((track) => track.id === trackId)
            ?.clips.find((clip) => clip.id === clipId);
        if (
            !admitted ||
            !actual ||
            actual.audioLoopPassEntrySeconds !== 1 ||
            actual.audioLoopPassOriginBeat !== 4 ||
            actual.audioOffsetSeconds !== 0
        ) {
            throw new Error('Canonical reset fixture was not admitted');
        }
        const warnings: string[] = [];
        const audio = await renderOffline({
            durationBeats: 8,
            sampleRate: 48000,
            tailSeconds: 0,
            onWarning: (message: string) => warnings.push(message),
        });
        const data = audio.getChannelData(0);
        return { admitted: actual, samples: [3.95, 4.05].map((beat) => data[Math.round(beat * 24000)]), warnings };
    });
    expect(result.admitted).toMatchObject({
        audioOffsetSeconds: 0,
        audioLoopStartSeconds: 0.25,
        audioLoopPassEntrySeconds: 1,
        audioLoopPassOriginBeat: 4,
    });
    expect(result.warnings).toEqual([]);
    expect(result.samples[0]).toBeGreaterThan(0.05);
    expect(result.samples[1] / result.samples[0]).toBeCloseTo(3, 3);
});
