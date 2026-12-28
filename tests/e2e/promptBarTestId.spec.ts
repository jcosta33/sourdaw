import { type Page } from '@playwright/test';

import { expect, test } from './e2eTest';
import { launch_new_project, open_audio_status, setupWorkspace, wait_for_workspace_ready } from './e2eUtils';

test.describe('Prompt bar and AI action history', () => {
    test.beforeEach(async ({ page }) => {
        test.setTimeout(120000);
        await setupWorkspace(page);
        await launch_new_project(page);
    });

    test('AI action history opens empty and the toggle dismisses it', async ({ page }) => {
        const toggle = page.getByRole('button', { name: 'Toggle AI action history', exact: true });
        const close = page.getByRole('button', { name: 'Close action history', exact: true });

        await expect(close).toHaveCount(0);
        await toggle.click();
        await expect(close).toBeVisible();
        await expect(page.getByText('No actions yet', { exact: true })).toBeVisible();

        await toggle.click();
        await expect(close).toHaveCount(0);
        await expect(page.getByText('No actions yet', { exact: true })).toHaveCount(0);
    });

    test('exposes the focused suggestion and clears it when dismissed', async ({ page }) => {
        const input = page.getByRole('combobox', { name: 'Prompt command input', exact: true });
        await input.focus();
        await input.fill('Add MIDI Track');
        const listbox = page.getByRole('listbox', { name: 'Command suggestions', exact: true });
        await expect(listbox).toBeVisible();
        await expect(input).toBeFocused();
        await expect(input).toHaveAttribute('aria-expanded', 'true');
        const listboxId = await listbox.getAttribute('id');
        expect(listboxId).toBeTruthy();
        await expect(input).toHaveAttribute('aria-controls', listboxId!);
        await input.press('ArrowDown');
        await expect(input).toBeFocused();
        const selected = listbox.getByRole('option', { selected: true });
        await expect(selected).toBeVisible();
        const selectedId = await selected.getAttribute('id');
        expect(selectedId).toBeTruthy();
        await expect(input).toHaveAttribute('aria-activedescendant', selectedId!);
        await input.press('Escape');
        await expect(input).toBeFocused();
        await expect(listbox).toHaveCount(0);
        await expect(input).toHaveAttribute('aria-expanded', 'false');
        await expect(input).not.toHaveAttribute('aria-controls');
        await expect(input).not.toHaveAttribute('aria-activedescendant');
    });

    test('choosing Add MIDI Track from prompt suggestions creates a track and lists it in action history', async ({
        page,
    }) => {
        const input = page.getByRole('combobox', { name: 'Prompt command input', exact: true });
        const close = page.getByRole('button', { name: 'Close action history', exact: true });

        await input.click();
        await input.fill('Add MIDI Track');
        await expect(input).toHaveAttribute('aria-expanded', 'true');

        const suggestions = page.getByRole('listbox', { name: 'Command suggestions', exact: true });
        await expect(suggestions).toBeVisible();
        await suggestions.getByRole('option', { name: 'Add MIDI Track Track', exact: true }).click();

        await expect(page.getByRole('status').filter({ hasText: 'Executed: Add MIDI Track' })).toBeVisible();
        const card = await open_audio_status(page);
        const last = card.getByText(/^Last: Add midi track /);
        await expect(last).toBeVisible();
        const lastAction = (await last.innerText()).replace(/^Last:\s*/, '');

        const trackList = page.getByRole('grid', { name: /Track list/i }).first();
        await expect(trackList).toBeVisible();
        await expect.poll(() => trackList.getByRole('row').count()).toBeGreaterThan(0);
        await expect(input).toHaveValue('');

        await expect(close).toHaveCount(0);

        const toggle = page.getByRole('button', { name: 'Toggle AI action history', exact: true });
        await toggle.click();
        await expect(close).toBeVisible();
        await expect(page.getByText('No actions yet', { exact: true })).toHaveCount(0);
        // The change toast repeats the action's text, so only the history panel is searched.
        const historyPanel = page.locator('[data-slot="header-band"]').filter({ has: close }).locator('..');
        await expect(historyPanel.getByText(lastAction, { exact: true })).toBeVisible();

        await toggle.click();
        await expect(close).toHaveCount(0);
    });
});

const CONCRETE_PULSE_SELECTIONS = [
    {
        label: 'Warehouse Atmosphere',
        trackName: 'Warehouse Atmosphere',
        clipName: 'Warehouse Tone',
        tags: ['Warehouse Atmosphere', 'Warehouse Tone'],
    },
    {
        label: 'Showcase Instruments',
        trackName: 'Showcase Instruments',
        clipName: null,
        tags: ['Showcase Instruments'],
    },
    {
        label: 'Syncopated Machinery',
        trackName: 'Rim & Shaker',
        clipName: 'Syncopated Machinery',
        tags: ['Rim & Shaker', 'Syncopated Machinery'],
    },
] as const;

async function selectPromptContext(page: Page, selection: (typeof CONCRETE_PULSE_SELECTIONS)[number]): Promise<void> {
    await page.evaluate(
        async ({ trackName, clipName }) => {
            const { trackStore } = await import('/src/modules/Arrangement/stores/index.ts');
            const { clearClipSelection, selectClip, selectTrack } =
                await import('/src/modules/Arrangement/useCases/index.ts');
            const state = trackStore.value;
            if (state === null) {
                throw new Error('The demo arrangement is unavailable');
            }
            const track = state.tracks.find((candidate) => candidate.name === trackName);
            if (track === undefined) {
                throw new Error(`The demo track "${trackName}" is unavailable`);
            }
            clearClipSelection();
            selectTrack(track.id);
            if (clipName === null) {
                return;
            }
            const clip = state.tracks
                .flatMap((candidate) => candidate.clips)
                .find((candidate) => candidate.name === clipName);
            if (clip === undefined) {
                throw new Error(`The demo clip "${clipName}" is unavailable`);
            }
            selectClip(clip.id);
        },
        { trackName: selection.trackName, clipName: selection.clipName }
    );
}

async function readPromptTagGeometry(page: Page, tags: readonly string[]) {
    return page.evaluate((expectedTags) => {
        const header = document.querySelector<HTMLElement>('header[aria-label="Transport controls"]');
        const titleRow = document.querySelector<HTMLElement>('.transport-bar__title-row');
        const titlePrompt = document.querySelector<HTMLElement>('.transport-bar__title-prompt');
        const form = header?.querySelector<HTMLElement>('form') ?? null;
        if (header === null || titleRow === null || titlePrompt === null || form === null) {
            throw new Error('The transport title strip is unavailable');
        }
        const labels = expectedTags.map((title) => {
            const label = Array.from(form.querySelectorAll<HTMLElement>('span[title]')).find(
                (candidate) => candidate.title === title
            );
            if (label === undefined) {
                throw new Error(`The selection tag "${title}" is unavailable`);
            }
            const style = window.getComputedStyle(label);
            const bounds = label.getBoundingClientRect();
            return {
                title,
                clientWidth: label.clientWidth,
                scrollWidth: label.scrollWidth,
                maxWidth: style.maxWidth,
                textOverflow: style.textOverflow,
                insideHeader:
                    bounds.left >= header.getBoundingClientRect().left &&
                    bounds.right <= header.getBoundingClientRect().right,
            };
        });
        const overflow = (element: HTMLElement): number => element.scrollWidth - element.clientWidth;
        return {
            labels,
            overflow: {
                header: overflow(header),
                titleRow: overflow(titleRow),
                titlePrompt: overflow(titlePrompt),
                promptForm: overflow(form),
            },
        };
    }, tags);
}

test.describe('Concrete Pulse selection tags', () => {
    test('shows the demo selection names whole without overflowing the title strip', async ({ page }) => {
        test.setTimeout(120_000);
        await setupWorkspace(page);
        await page.locator('#launch-demo-project').click();
        await page.getByRole('button', { name: /Concrete Pulse/i }).click();
        await wait_for_workspace_ready(page);
        const header = page.getByRole('toolbar', { name: 'Transport controls' });

        for (const selection of CONCRETE_PULSE_SELECTIONS) {
            await selectPromptContext(page, selection);
            for (const title of selection.tags) {
                await expect(header.getByTitle(title, { exact: true })).toBeVisible();
            }

            for (const width of [1440, 1024]) {
                await page.setViewportSize({ width, height: 900 });
                await page.evaluate(
                    () =>
                        new Promise<void>((resolve) =>
                            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                        )
                );
                const geometry = await readPromptTagGeometry(page, selection.tags);
                for (const label of geometry.labels) {
                    expect(label.scrollWidth, `${width}px: "${label.title}" is ellipsized`).toBeLessThanOrEqual(
                        label.clientWidth
                    );
                    expect(label.maxWidth, `"${label.title}" keeps a bounded guard`).not.toBe('none');
                    expect(label.textOverflow, `"${label.title}" keeps its ellipsis guard`).toBe('ellipsis');
                    expect(label.insideHeader, `"${label.title}" stays in the header`).toBe(true);
                }
                expect(geometry.overflow, `${width}px title strip overflow`).toEqual({
                    header: 0,
                    titleRow: 0,
                    titlePrompt: 0,
                    promptForm: 0,
                });
            }
        }
    });
});
