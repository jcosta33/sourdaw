import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { type Page } from '@playwright/test';
import { stringify } from 'superjson';

import { type AppAction } from '../../src/utils/handlerContract';

import { chooseProjectDirectory } from './chosenProjectDirectory';
import { test } from './compiledPersistenceTest';
import { expect } from './e2eTest';
import { add_midi_track, enable_direct_e2e_viewport, launch_new_project } from './e2eUtils';

const ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const TIMEOUT = 30_000;
const FRACTIONAL = 'Fractional marker';
const SECTION = 'Fractional section';
const INTEGRAL = 'Whole beat control';

test.use({ actionTimeout: TIMEOUT, navigationTimeout: TIMEOUT });

type Timeline = NonNullable<typeof import('./persistedHydrationEntry').arrangement.markerStore.value>;
type Entry = {
    kind: string;
    action?: AppAction;
    inverseAction?: AppAction;
    redoAction?: AppAction;
};
type Snapshot = {
    projectId: string;
    witness: string;
    raw: Timeline;
    projected: Timeline;
    mirror: { projectId?: string; witness?: string; past: Entry[]; future: Entry[] };
};

async function snapshot(page: Page): Promise<Snapshot> {
    const serialized = await page.evaluate(async () => {
        const entryPath = '/e2e/persisted-hydration.js';
        const { arrangement, crdt, project }: typeof import('./persistedHydrationEntry') = await import(entryPath);
        const state = project.projectStore.value;
        const document = crdt.getCrdtDoc('root');
        const projected = arrangement.markerStore.value;
        if (!state?.initialized || state.loading || !state.projectId || !document || !projected) {
            throw new Error('The active project has not hydrated');
        }
        const mirror = sessionStorage.getItem('sourdaw-undo-session');
        if (!mirror) {
            throw new Error('The production undo session mirror is absent');
        }
        return JSON.stringify({
            projectId: state.projectId,
            witness: crdt.captureDurableDocumentWitness(),
            raw: document.markers,
            projected,
            mirror: JSON.parse(mirror),
        });
    });
    return JSON.parse(serialized);
}

async function expectTimeline(page: Page, projectId: string, expected: Timeline): Promise<void> {
    await expect
        .poll(
            async () => {
                const state = await snapshot(page);
                return { projectId: state.projectId, raw: state.raw, projected: state.projected };
            },
            { timeout: TIMEOUT }
        )
        .toEqual({ projectId, raw: expected, projected: expected });
    const markers = page.getByRole('group', { name: 'Timeline markers', exact: true });
    const fractional = expected.markers.find((marker) => marker.name === FRACTIONAL);
    const integral = expected.markers.find((marker) => marker.name === INTEGRAL);
    const section = expected.sections.find((entry) => entry.name === SECTION);
    if (!fractional || !integral || !section) {
        throw new Error('The three expected timeline items are absent');
    }
    const fractionalBeat = fractional.beat === 2.5 ? 3 : 4;
    const integralBeat = integral.beat === 20 ? 1 : 2;
    const sectionBeat = section.startBeat === 2.5 ? 3 : 4;
    await expect(markers.getByRole('button', { name: new RegExp(`^${FRACTIONAL},`) })).toHaveAccessibleName(
        `${FRACTIONAL}, bar 1, beat ${fractionalBeat}`
    );
    await expect(markers.getByRole('button', { name: new RegExp(`^${INTEGRAL},`) })).toHaveAccessibleName(
        `${INTEGRAL}, bar 6, beat ${integralBeat}`
    );
    await expect(
        page
            .getByRole('region', { name: 'Arrangement sections', exact: true })
            .getByRole('button', { name: new RegExp(`^${SECTION},`) })
    ).toHaveAccessibleName(`${SECTION}, bar 1, beat ${sectionBeat}`);
}

async function palette(page: Page, label: string): Promise<void> {
    await page.keyboard.press(`${MOD}+k`);
    const input = page.getByTestId('command-palette-input');
    await expect(input).toBeVisible();
    await input.fill(label);
    await page
        .getByRole('option')
        .filter({ has: page.getByText(label, { exact: true }) })
        .click();
    await expect(input).toHaveCount(0);
}

function movedTimeline(seed: Timeline, fractional: boolean, section: boolean, integral: boolean): Timeline {
    return {
        markers: seed.markers.map((marker) => {
            if (marker.name === FRACTIONAL && fractional) {
                return { ...marker, beat: 3.5 };
            }
            if (marker.name === INTEGRAL && integral) {
                return { ...marker, beat: 21 };
            }
            return marker;
        }),
        sections: seed.sections.map((entry) => {
            if (entry.name === SECTION && section) {
                return { ...entry, startBeat: 3.5, endBeat: 11.25 };
            }
            return entry;
        }),
    };
}

function moveEntries(state: Snapshot): Entry[] {
    expect(state.mirror.projectId).toBe(state.projectId);
    const entries = state.mirror.past.slice(-3);
    expect(entries.map((entry) => entry.action?.type)).toEqual(['moveMarker', 'moveSection', 'moveMarker']);
    for (const entry of entries) {
        expect(entry.kind).toBe('action');
        expect(entry.inverseAction?.type).toBe(entry.action?.type);
        expect(entry.redoAction?.type).toBe(entry.action?.type);
    }
    return entries;
}

test('fractional marker and section keyboard history survives a saved same-tab app reopen', async ({ page }, info) => {
    test.setTimeout(180_000);
    const capabilities: string[] = [];
    page.on('console', (message) => {
        if (message.text().includes('[capabilities]')) {
            capabilities.push(message.text());
        }
    });
    await enable_direct_e2e_viewport(page);
    await page.addInitScript((dismissed: string) => {
        localStorage.setItem('wd:onboarding-completed', '1');
        localStorage.setItem('sourdaw-alpha-notice-dismissed', dismissed);
        localStorage.setItem('wd:first-load-hint-shown', '1');
    }, stringify(true));
    const response = await page.goto('/');
    expect(decodeURIComponent(response?.headers()['x-sourdaw-root'] ?? '')).toBe(ROOT);
    await expect.poll(() => capabilities.length, { timeout: 45_000 }).toBeGreaterThan(0);
    await launch_new_project(page);
    await add_midi_track(page);
    await page.evaluate(
        async ({ fractional, section, integral }) => {
            const entryPath = '/e2e/persisted-hydration.js';
            const { command }: typeof import('./persistedHydrationEntry') = await import(entryPath);
            await command.executeAppAction({ type: 'addMarker', payload: { beat: 2.5, name: fractional } });
            await command.executeAppAction({
                type: 'addSection',
                payload: { startBeat: 2.5, endBeat: 10.25, name: section },
            });
            await command.executeAppAction({ type: 'addMarker', payload: { beat: 20, name: integral } });
        },
        { fractional: FRACTIONAL, section: SECTION, integral: INTEGRAL }
    );
    const initial = await snapshot(page);
    expect(initial.projected.markers.map(({ name, beat }) => ({ name, beat }))).toEqual([
        { name: FRACTIONAL, beat: 2.5 },
        { name: INTEGRAL, beat: 20 },
    ]);
    expect(initial.projected.sections.map(({ name, startBeat, endBeat }) => ({ name, startBeat, endBeat }))).toEqual([
        { name: SECTION, startBeat: 2.5, endBeat: 10.25 },
    ]);
    await expectTimeline(page, initial.projectId, initial.projected);

    const fractionalFlag = page
        .getByRole('group', { name: 'Timeline markers', exact: true })
        .getByRole('button', { name: new RegExp(`^${FRACTIONAL},`) });
    await expect(fractionalFlag).toBeVisible();
    await fractionalFlag.focus();
    await expect(fractionalFlag).toBeFocused();
    await fractionalFlag.press('Alt+ArrowRight');
    await expectTimeline(page, initial.projectId, movedTimeline(initial.projected, true, false, false));
    const sectionFlag = page
        .getByRole('region', { name: 'Arrangement sections', exact: true })
        .getByRole('button', { name: new RegExp(`^${SECTION},`) });
    await expect(sectionFlag).toBeVisible();
    await sectionFlag.focus();
    await expect(sectionFlag).toBeFocused();
    await sectionFlag.press('Alt+ArrowRight');
    await expectTimeline(page, initial.projectId, movedTimeline(initial.projected, true, true, false));
    const integralFlag = page
        .getByRole('group', { name: 'Timeline markers', exact: true })
        .getByRole('button', { name: new RegExp(`^${INTEGRAL},`) });
    await expect(integralFlag).toBeVisible();
    await integralFlag.focus();
    await expect(integralFlag).toBeFocused();
    await integralFlag.press('Alt+ArrowRight');
    const moved = movedTimeline(initial.projected, true, true, true);
    await expectTimeline(page, initial.projectId, moved);

    await chooseProjectDirectory(page);
    await palette(page, 'Save Project');
    await expect(page.locator('[title="Unsaved changes"]')).toHaveCount(0, { timeout: TIMEOUT });
    await expect
        .poll(
            async () => {
                const state = await snapshot(page);
                return state.mirror.witness === state.witness;
            },
            { timeout: TIMEOUT }
        )
        .toBe(true);
    const saved = await snapshot(page);
    const entries = moveEntries(saved);
    await info.attach('saved-marker-history', {
        body: JSON.stringify(saved, null, 2),
        contentType: 'application/json',
    });

    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    const boots = capabilities.length;
    const reload = await page.reload({ waitUntil: 'domcontentloaded' });
    expect(decodeURIComponent(reload?.headers()['x-sourdaw-root'] ?? '')).toBe(ROOT);
    await expect.poll(() => capabilities.length, { timeout: 45_000 }).toBeGreaterThan(boots);
    await expect(page.getByRole('group', { name: 'Playback controls' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => performance.timeOrigin)).toBeGreaterThan(timeOrigin);
    await expect
        .poll(
            () =>
                page.evaluate(async (projectId: string) => {
                    const entryPath = '/e2e/persisted-hydration.js';
                    const { project }: typeof import('./persistedHydrationEntry') = await import(entryPath);
                    const state = project.projectStore.value;
                    return state?.initialized === true && state.loading === false && state.projectId === projectId;
                }, initial.projectId),
            { timeout: TIMEOUT }
        )
        .toBe(true);
    await expectTimeline(page, initial.projectId, moved);
    const reopened = await snapshot(page);
    expect(reopened.mirror.witness).toBe(reopened.witness);
    expect(moveEntries(reopened)).toEqual(entries);

    const undo = page.getByRole('button', { name: 'Undo', exact: true });
    const redo = page.getByRole('button', { name: 'Redo', exact: true });
    for (const expected of [
        movedTimeline(initial.projected, true, true, false),
        movedTimeline(initial.projected, true, false, false),
        initial.projected,
    ]) {
        await expect(undo).toBeEnabled();
        await undo.click();
        await expectTimeline(page, initial.projectId, expected);
    }
    for (const expected of [
        movedTimeline(initial.projected, true, false, false),
        movedTimeline(initial.projected, true, true, false),
        moved,
    ]) {
        await expect(redo).toBeEnabled();
        await redo.click();
        await expectTimeline(page, initial.projectId, expected);
    }
    const redone = await snapshot(page);
    expect(moveEntries(redone)).toEqual(entries);
    await info.attach('reopened-marker-history-replayed', {
        body: JSON.stringify(redone, null, 2),
        contentType: 'application/json',
    });
    await info.attach('reopened-marker-ui', { body: await page.screenshot(), contentType: 'image/png' });
});
