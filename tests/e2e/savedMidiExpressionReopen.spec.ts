import { expect, test } from './e2eTest';
import { launch_new_project, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

const PROJECT = 'Saved MIDI expression witness';
const MODIFIER = process.platform === 'darwin' ? 'Meta' : 'Control';

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectExpressionPresence(notes: unknown, expected: readonly object[]): void {
    expect(notes).toMatchObject([...expected]);
    if (!Array.isArray(notes)) {
        throw new TypeError('MIDI notes are missing');
    }
    const absent = notes.find((note: unknown) => isRecord(note) && note.id === 'expression-absent');
    const zero = notes.find((note: unknown) => isRecord(note) && note.id === 'expression-zero');
    if (!isRecord(absent) || !isRecord(zero)) {
        throw new Error('Expression presence controls are missing');
    }
    for (const key of ['pressure', 'slide', 'pitchBend', 'pitchBendRangeSemitones', 'expression']) {
        expect(Object.hasOwn(absent, key)).toBe(false);
    }
    for (const key of ['pressure', 'slide', 'pitchBend']) {
        expect(Object.hasOwn(zero, key)).toBe(true);
    }
}

test('Save Project and Open Recent preserve optional MIDI expression in original units', async ({ page }) => {
    test.setTimeout(120_000);
    await setupWorkspace(page);
    await launch_new_project(page);
    await page.getByTestId('project-name').click();
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    await page.locator('input:focus').fill(PROJECT);
    await page.locator('input:focus').press('Enter');

    const fixture = await page.evaluate(async () => {
        const [{ executeAppAction }, { trackStore }, { midiStore }, { projectStore }] = await Promise.all([
            import('/src/modules/Command/useCases/index.ts'),
            import('/src/modules/Arrangement/stores/index.ts'),
            import('/src/modules/MIDI/stores/index.ts'),
            import('/src/modules/Project/stores/index.ts'),
        ]);
        await executeAppAction({ type: 'addTrack', payload: { name: 'Expression fixture', kind: 'midi' } });
        const track = trackStore.value?.tracks.find((entry) => entry.name === 'Expression fixture');
        const projectId = projectStore.value?.projectId;
        if (!track || !projectId) {
            throw new Error('Fixture track or project is missing');
        }
        const clipId = `clip-${crypto.randomUUID()}`;
        await executeAppAction({
            type: 'addClip',
            payload: { id: clipId, trackId: track.id, name: 'Expression', type: 'midi', startBeat: 0, endBeat: 4 },
        });
        const notesByClipId = midiStore.value?.notesByClipId ?? {};
        const expectedNotesBucketPresent = Object.hasOwn(notesByClipId, clipId);
        const before = notesByClipId[clipId] ?? [];
        if (before.length > 0) {
            throw new Error('New MIDI clip already contains notes');
        }
        const notes = [
            { id: 'expression-absent', pitch: 60, startBeat: 0, duration: 1, velocity: 80, probability: 100 },
            {
                id: 'expression-zero',
                pitch: 61,
                startBeat: 1,
                duration: 1,
                velocity: 80,
                probability: 100,
                pressure: 0,
                slide: 0,
                pitchBend: 0,
                pitchBendRangeSemitones: 2,
            },
            {
                id: 'expression-signed',
                pitch: 62,
                startBeat: 2,
                duration: 1,
                velocity: 80,
                probability: 100,
                pressure: 91,
                slide: 37,
                pitchBend: -4096,
                pitchBendRangeSemitones: 24,
                expression: {
                    pressure: [{ offsetBeats: 0.25, value: 103 }],
                    slide: [{ offsetBeats: 0.5, value: 52 }],
                    pitchBend: [{ offsetBeats: 0.75, value: 2048 }],
                },
            },
        ];
        await executeAppAction({
            type: 'restoreMidiClipNotes',
            payload: { clipId, notes, expectedNotes: before, expectedNotesBucketPresent, notesBucketPresent: true },
        });
        return { projectId, clipId, notes };
    });

    const observe = () =>
        page.evaluate(async ({ clipId }) => {
            const [{ midiStore }, { projectStore }, { getCrdtDoc }] = await Promise.all([
                import('/src/modules/MIDI/stores/index.ts'),
                import('/src/modules/Project/stores/index.ts'),
                import('/src/modules/CrdtDocument/useCases/index.ts'),
            ]);
            const root = getCrdtDoc<{ midi?: typeof midiStore.value }>('root');
            return {
                projectId: projectStore.value?.projectId,
                ready: projectStore.value?.initialized === true && projectStore.value.loading === false,
                projected: midiStore.value?.notesByClipId[clipId],
                raw: root?.midi?.notesByClipId[clipId],
            };
        }, fixture);

    const before = await observe();
    expect(before.projectId).toBe(fixture.projectId);
    expectExpressionPresence(before.projected, fixture.notes);
    expectExpressionPresence(before.raw, fixture.notes);
    expect(before.raw).toEqual(before.projected);
    await page.keyboard.press(`${MODIFIER}+k`);
    await page.getByTestId('command-palette-input').fill('Save Project');
    await page
        .getByRole('option')
        .filter({ has: page.getByText('Save Project', { exact: true }) })
        .click();
    await expect(page.getByTitle('Unsaved changes')).toHaveCount(0, { timeout: 30_000 });

    const saved = await page.evaluate(async (name) => {
        const { getRecentProjects } = await import('/src/modules/Project/useCases/index.ts');
        const entry = getRecentProjects().find((item) => item.name === name);
        if (!entry) {
            throw new Error('Named recent project is missing');
        }
        const raw = await new Promise<unknown>((resolve, reject) => {
            const open = indexedDB.open('sourdaw-projects', 1);
            open.onerror = () => reject(open.error ?? new Error('Cannot open named project database'));
            open.onsuccess = () => {
                const database = open.result;
                const transaction = database.transaction('projects', 'readonly');
                const request = transaction.objectStore('projects').get(entry.key);
                transaction.oncomplete = () => {
                    database.close();
                    resolve(request.result);
                };
                transaction.onerror = () => {
                    database.close();
                    reject(transaction.error ?? new Error('Named project read failed'));
                };
                transaction.onabort = () => {
                    database.close();
                    reject(transaction.error ?? new Error('Project read aborted'));
                };
            };
        });
        if (typeof raw !== 'string') {
            throw new TypeError('Named project JSON is missing');
        }
        const data: unknown = JSON.parse(raw);
        return data;
    }, PROJECT);

    expect(saved).toMatchObject({
        meta: { projectId: fixture.projectId },
        midi: { notesByClipId: { [fixture.clipId]: fixture.notes } },
    });
    if (!isRecord(saved) || !isRecord(saved.midi) || !isRecord(saved.midi.notesByClipId)) {
        throw new Error('Named project MIDI notes are missing');
    }
    expectExpressionPresence(saved.midi.notesByClipId[fixture.clipId], fixture.notes);
    await page.getByTestId('project-name').click();
    await page.getByTestId('menu-new-project').click();
    await expect
        .poll(async () => {
            const current = await observe();
            return current.ready && !!current.projectId && current.projectId !== fixture.projectId;
        })
        .toBe(true);
    await wait_for_workspace_ready(page);
    await page.getByTestId('project-name').click();
    await page.getByRole('menuitem', { name: 'Recent', exact: true }).hover();
    await page.getByRole('menuitem', { name: new RegExp(PROJECT) }).click();
    await expect
        .poll(async () => {
            const current = await observe();
            return current.ready && current.projectId === fixture.projectId;
        })
        .toBe(true);
    const reopened = await observe();
    expect(reopened.projected).toEqual(before.projected);
    expect(reopened.raw).toEqual(before.raw);
    for (const notes of [reopened.projected, reopened.raw]) {
        expectExpressionPresence(notes, fixture.notes);
    }
});
