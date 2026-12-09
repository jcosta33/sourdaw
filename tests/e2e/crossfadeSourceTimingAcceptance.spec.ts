import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace } from './e2eUtils';

test('stretched loop keeps source timing through crossfade, history and reopen', async ({ page }) => {
    test.setTimeout(150000);
    await setupWorkspace(page);
    await launch_new_project(page);
    const result = await page.evaluate(async () => {
        const { executeAppAction, undo, redo } = await import('/src/modules/Command/useCases/index.ts');
        const { cacheAudioBuffer, renderOffline } = await import('/src/modules/AudioEngine/useCases/index.ts');
        const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
        const { audioBufferCache } = await import('/src/modules/AudioEngine/stores/index.ts');
        const trackId = crypto.randomUUID(),
            a = crypto.randomUUID(),
            b = crypto.randomUUID();
        await executeAppAction({ type: 'setTempo', payload: { bpm: 120 } });
        await executeAppAction({ type: 'addTrack', payload: { id: trackId, name: 'Probe', kind: 'audio' } });
        const silent = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        const source = new AudioBuffer({ length: 192000, numberOfChannels: 1, sampleRate: 48000 });
        for (const frame of [36000, 60000, 84000]) source.getChannelData(0)[frame] = 1;
        const silentId = cacheAudioBuffer({ buffer: silent }),
            sourceId = cacheAudioBuffer({ buffer: source });
        await executeAppAction({
            type: 'addClip',
            payload: { id: a, trackId, name: 'A', startBeat: 0, endBeat: 4, type: 'audio', audioBufferId: silentId },
        });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: b,
                trackId,
                name: 'B',
                startBeat: 4,
                endBeat: 12,
                type: 'audio',
                audioBufferId: sourceId,
                audioOffsetBeats: 0.5,
            },
        });
        await executeAppAction({ type: 'setClipStretchMode', payload: { clipId: b, mode: 'repitch' } });
        await executeAppAction({ type: 'setClipStretchRatio', payload: { clipId: b, ratio: 2 } });
        await executeAppAction({ type: 'setClipLoop', payload: { clipId: b, enabled: true } });
        await executeAppAction({ type: 'setClipLoopLength', payload: { clipId: b, loopLength: 4 } });
        await executeAppAction({ type: 'trimClipEnd', payload: { clipId: b, newEndBeat: 12 } });
        async function capture() {
            const clips = structuredClone(trackStore.value!.tracks.find((track) => track.id === trackId)!.clips);
            const warnings: string[] = [];
            const audio = await renderOffline({
                durationBeats: 12,
                sampleRate: 48000,
                tailSeconds: 0,
                onWarning: (message: string) => warnings.push(message),
            });
            const data = audio.getChannelData(0),
                frames: number[] = [];
            for (let i = 102000; i < data.length; i++)
                if (Math.abs(data[i]) > 0.1 && (i === 0 || Math.abs(data[i - 1]) <= 0.1)) frames.push(i);
            const buffer = audioBufferCache.get(clips.find((clip) => clip.id === b)!.audioBufferId!);
            if (!buffer) throw new Error('B source unavailable');
            const sourceSamples = [36000, 60000, 84000].map((frame) => buffer.getChannelData(0)[frame]);
            return { clips, frames, warnings, sourceSamples };
        }
        const before = await capture();
        const action = await executeAppAction({
            type: 'crossfadeClips',
            payload: { clipAId: a, clipBId: b, durationBeats: 1 },
        });
        const after = await capture();
        const undone = await undo();
        const undoState = await capture();
        const redone = await redo();
        const redoState = await capture();
        const { saveProject, loadRecentProject, getProjectSnapshotKey } =
            await import('/src/modules/Project/useCases/index.ts');
        const { projectStore } = await import('/src/modules/Project/stores/index.ts');
        const createdAt = projectStore.value?.createdAt;
        if (createdAt === undefined) throw new Error('Project identity unavailable');
        const saved = await saveProject();
        const loaded = saved
            ? await loadRecentProject(getProjectSnapshotKey(createdAt), { requireDurable: true })
            : 'not-attempted';
        const reopened = await capture();
        return { action, undone, redone, before, after, undoState, redoState, saved, loaded, reopened };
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
    expect(result.reopened.frames).toEqual(result.before.frames);
    expect(result.reopened.sourceSamples).toEqual([1, 1, 1]);
});
