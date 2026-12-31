import { type Frame, type FrameLocator, type Locator, type Page } from '@playwright/test';
import { stringify as superjsonStringify } from 'superjson';

import { DIRECT_E2E_VIEWPORT_NAME } from '../../src/app/resolveAppComposition';

import { expect } from './e2eTest';
import { attach_first_paint_console, format_first_paint_timeout_diagnosis } from './firstPaintDiagnostics';

import type { DirectProjectSetupModule } from './directProjectSetupContract';

export const LAUNCH_SCREEN_NAME = 'Sourdaw — start a project';
const PLAYBACK_CONTROLS_NAME = 'Playback controls';
/**
 * The launch overlay is the application's first paint, so it is bounded
 * independently of the suite ceiling: it admits a cold Vite transform while a
 * genuine hang still fails well before the multi-step allowance. Every spec
 * that waits on that overlay should do so through
 * `wait_for_launch_first_paint` — a bare wait that times out carries only
 * "element(s) not found", while the helper fails with the boot-phase diagnosis
 * the run's log keeps (#4781: a red smoke leg whose page state was
 * unrecoverable because the job uploads no trace).
 */
export const LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS = 45_000;

/**
 * Storage keys this realm seeds or reads to steer first-run state. Each
 * restates a key the product owns — models constants must not cross module
 * boundaries, so the e2e realm keeps its own spelling next to a pointer:
 * alpha notice: `src/modules/WorkspaceShell/stores/alphaNoticeStore.ts`;
 * preferences: `src/modules/Preferences/stores/preferencesStore.ts`;
 * recent projects: `RECENT_PROJECTS_KEY` in
 * `src/modules/Project/models/ProjectData.ts`. The union in
 * `src/infra/store/storage/LocalStorageKeys.ts` inventories every key for the
 * cookie/localStorage policy, which is why these keys carry legal-visibility
 * weight on top of the round-trip one.
 */
const ALPHA_NOTICE_DISMISSED_STORAGE_KEY = 'sourdaw-alpha-notice-dismissed';
export const PREFERENCES_STORAGE_KEY = 'sourdaw-preferences';
export const RECENT_PROJECTS_STORAGE_KEY = 'sourdaw-recent-projects';

type LaunchFromTemplateInput = {
    page: Page;
    template_name: string | RegExp;
};

type SetupWorkspaceOptions = {
    /** Fresh-context persistence proofs must keep their own saved data across reload. */
    clearLocalStorage?: boolean;
    localStorage?: Array<{ name: string; value: string }>;
};

/**
 * Existing E2E specs address the application through Playwright's Page fixture.
 * Keep that stable on either a reused development server or the e2e-mode server,
 * while the dedicated browser-display-scale spec exercises the production iframe
 * boundary directly.
 */
export async function enable_direct_e2e_viewport(page: Page): Promise<void> {
    // The page-scoped script covers this Page's first and later documents; the
    // context script covers subsequently created Pages and frames. The name
    // rides the argument channel: an init script's free variables do not
    // exist in the page realm, only its serialized body does.
    await page.addInitScript((viewportName: string) => {
        window.name = viewportName;
    }, DIRECT_E2E_VIEWPORT_NAME);
    await page.context().addInitScript((viewportName: string) => {
        window.name = viewportName;
    }, DIRECT_E2E_VIEWPORT_NAME);
}

/**
 * Common setup for E2E tests: bypasses the onboarding tour, alpha notice, and
 * delayed first-load shortcut hint via local storage, then navigates to the
 * root URL and ensures basic DOM loading is complete.
 */
export async function setupWorkspace(page: Page, options: SetupWorkspaceOptions = {}): Promise<void> {
    page.on('console', (msg) => console.log(`[Browser Console] ${msg.text()}`));
    page.on('pageerror', (err) => console.log(`[Browser Error] ${err}`));
    // Attached before the navigation so the first-paint wait's timeout
    // diagnosis (see wait_for_launch_first_paint) covers the whole boot, not
    // just the wait's own window.
    attach_first_paint_console(page);

    // The alpha-notice flag is read through `createLocalStorage` (superjson),
    // so the value must be in superjson's serialized form for the store to
    // parse it as boolean `true`.
    const alphaDismissed = superjsonStringify(true);

    await enable_direct_e2e_viewport(page);
    await page.addInitScript(
        ({ alphaDismissed, alphaNoticeKey, clearLocalStorage, localStorage }) => {
            if (clearLocalStorage) {
                window.localStorage.clear();
            }
            window.localStorage.setItem('wd:onboarding-completed', '1');
            window.localStorage.setItem(alphaNoticeKey, alphaDismissed);
            window.localStorage.setItem('wd:first-load-hint-shown', '1');
            for (const entry of localStorage) {
                window.localStorage.setItem(entry.name, entry.value);
            }
        },
        {
            alphaDismissed,
            alphaNoticeKey: ALPHA_NOTICE_DISMISSED_STORAGE_KEY,
            clearLocalStorage: options.clearLocalStorage ?? true,
            localStorage: options.localStorage ?? [],
        }
    );

    await page.goto('/');
    await page.waitForLoadState('domcontentloaded');
}

export async function wait_for_workspace_ready(page: Page): Promise<void> {
    // Launch loading text is transient; wait for the overlay to unmount instead.
    // A transparent overlay is still an aria-modal dialog, so an unscoped
    // getByRole('dialog') right after launch would also match it.
    // The overlay-exit waits on WASM DSP boot + template instantiation. Under
    // full-suite worker contention a heavy template (e.g. the full demo project)
    // can take well past the 5s default bound; match the panel-open bound
    // so a slow-but-healthy boot is not mistaken for a hang.
    await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByRole('group', { name: PLAYBACK_CONTROLS_NAME })).toBeVisible({
        timeout: 30_000,
    });
}

/**
 * Wait for the launch overlay — the app's first paint — bounded independently
 * of the suite ceiling: it admits a cold Vite transform while a genuine hang
 * still fails before the multi-step allowance. When the bound expires the
 * error carries the page's boot-phase progress from its own console (Vite
 * handshake, React render, WASM boot, `[capabilities]`), so a red leg
 * diagnoses itself instead of surfacing as an opaque "element(s) not found".
 */
type LaunchFirstPaintOptions = {
    firstPaintTimeoutMs?: number;
};

export async function wait_for_launch_first_paint(
    page: Page,
    { firstPaintTimeoutMs = LAUNCH_SCREEN_FIRST_PAINT_TIMEOUT_MS }: LaunchFirstPaintOptions = {}
): Promise<void> {
    const timeline = attach_first_paint_console(page);
    const startedAtMs = performance.now();
    try {
        await expect(page.getByLabel(LAUNCH_SCREEN_NAME)).toBeVisible({ timeout: firstPaintTimeoutMs });
    } catch (error) {
        throw new Error(
            format_first_paint_timeout_diagnosis({
                timeline,
                timeoutMs: firstPaintTimeoutMs,
                waitedMs: performance.now() - startedAtMs,
                underlyingMessage: error instanceof Error ? error.message : String(error),
            }),
            { cause: error }
        );
    }
}

const DIRECT_SETUP_ENTRY_PATH = '/e2e/direct-project-setup.js';

/**
 * Create a blank project by invoking newProject directly through the E2E-only
 * same-build module route, bypassing the launch-screen UI entirely. The entry
 * is served at a deterministic path in both dev mode (via the vite plugin
 * middleware) and built e2e mode (emitted at that path by the build). Throws
 * when newProject returns false — no fallback clicks.
 */
export async function launch_new_project(page: Page): Promise<void> {
    const result = await page.evaluate(async (entryPath: string) => {
        const { newProject } = (await import(entryPath)) as DirectProjectSetupModule;
        return newProject();
    }, DIRECT_SETUP_ENTRY_PATH);
    if (!result) {
        throw new Error('newProject returned false — project setup was refused or superseded');
    }
    await wait_for_workspace_ready(page);
}

/**
 * Create a new project through the launch-screen UI. Use this only for tests
 * that explicitly verify launch-screen behaviour (overlays, transitions, motion
 * preference). All other tests that just need an open project should use
 * launch_new_project.
 */
export async function launch_new_project_via_ui(page: Page, options: LaunchFirstPaintOptions = {}): Promise<void> {
    await wait_for_launch_first_paint(page, options);
    await page.locator('#launch-new-project').click();
    await wait_for_workspace_ready(page);
}

export async function launch_from_template({ page, template_name }: LaunchFromTemplateInput): Promise<void> {
    await wait_for_launch_first_paint(page);

    const template_button = page.getByRole('button', { name: template_name });
    await expect(template_button).toBeVisible({ timeout: 10_000 });
    await template_button.click();

    await wait_for_workspace_ready(page);
}

/**
 * Add a MIDI track from the empty arrangement's own empty-state button. A
 * fresh project starts with zero tracks (`createArrangement.ts`), so any spec
 * that needs a track-scoped control (e.g. the per-track arm button) must
 * create one first through this route or the command-palette equivalent.
 */
/**
 * Each wait carries its own budget so a slow boot fails loudly at the step that
 * is slow, instead of silently consuming the whole 90s test timeout here and
 * letting the spec's next locator (the arm button) absorb the expiry (#4299:
 * both record-toggle specs timed out at the arm click on CI's cold server while
 * passing locally against a warm one).
 */
const ADD_TRACK_STEP_TIMEOUT_MS = 15_000;

/**
 * Shows a track's variation lanes from its row menu; the row draws its variation key only while they
 * are shown. `root` is where the menu opens: the page, or the app frame.
 */
export async function show_variation_lanes(root: Page | Frame | FrameLocator, row: Locator): Promise<void> {
    await row.click({ button: 'right', position: { x: 8, y: 8 } });
    await root.getByRole('menuitemcheckbox', { name: 'Variation Lanes', exact: true }).click();
}

/**
 * The undo history opens from the Undo key's right-click. Forced, because the key is unavailable while the
 * history is empty and the press is taken by the group around it.
 */
export async function open_undo_history(page: Page): Promise<void> {
    await page.getByTestId('transport-undo').click({ button: 'right', force: true });
}

/**
 * The project bar's View menu holds Track List, Session, Virtual Keyboard, Generate, Macros and Preferences, and
 * the four panel keys where the bar has no room for them. Opens it when it is closed and returns it.
 */
export async function open_view_menu(root: Page | Frame | FrameLocator): Promise<Locator> {
    const menu = root.getByRole('menu', { name: 'View', exact: true });
    // A menu that has been dismissed stays drawn while it fades, so ask for its state.
    const openMenu = menu.and(root.locator('[data-state="open"]'));
    if ((await openMenu.count()) === 0) {
        await root.getByTestId('view-menu').click();
    }
    await expect(openMenu).toBeVisible();
    return menu;
}

/** Dismisses the View menu and waits until it is gone, so the next key press reaches the app. */
export async function close_view_menu(page: Page): Promise<void> {
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: 'View', exact: true })).toHaveCount(0);
}

/** Chooses a View menu entry by its test id, which closes the menu again. */
export async function choose_view_entry(root: Page | Frame | FrameLocator, testId: string): Promise<void> {
    await open_view_menu(root);
    await root.getByTestId(testId).click();
}

/** Macros is a view of the browser panel, asked for from the View menu, which also opens the panel. */
export async function open_browser_macros(page: Page): Promise<void> {
    const menu = await open_view_menu(page);
    await menu.getByRole('menuitem', { name: 'Macros…' }).click();
}

/** Project Settings is a view of the browser panel, asked for from the menu on the project's name. */
export async function open_browser_project_settings(page: Page): Promise<void> {
    await page.getByRole('button', { name: /^Project menu: / }).click();
    await page.getByRole('menuitem', { name: 'Project Settings…' }).click();
}

/**
 * The status bar keeps the engine figures and the project links in the card behind its audio key.
 * Opens the card when it is closed and returns it.
 */
export async function open_audio_status(page: Page): Promise<Locator> {
    const card = page.getByRole('dialog', { name: 'Audio status', exact: true });
    // A card that a click outside has dismissed stays drawn while it fades, so ask for its state.
    const openCard = card.and(page.locator('[data-state="open"]'));
    if ((await openCard.count()) === 0) {
        const footer = page.getByRole('contentinfo', { name: 'Application status' });
        await footer.getByRole('button', { name: /^Audio / }).click();
    }
    await expect(openCard).toBeVisible();
    return card;
}

/**
 * A track row draws its Arm, Input monitoring and More buttons only while it is pointed at, holds
 * keyboard focus or has them switched on. Points at the row holding `control`, so the control is
 * drawn before it is used.
 */
export async function hover_track_row(control: Locator): Promise<void> {
    await control.locator('xpath=ancestor::*[@role="row"][1]').hover({ position: { x: 8, y: 8 } });
}

export async function add_midi_track(page: Page): Promise<void> {
    const emptyStateMidiButton = page.locator('button').filter({ hasText: 'MIDI' }).filter({ hasText: 'Keys' });
    await emptyStateMidiButton.waitFor({ state: 'visible', timeout: ADD_TRACK_STEP_TIMEOUT_MS });
    await emptyStateMidiButton.click({ timeout: ADD_TRACK_STEP_TIMEOUT_MS });
    const trackList = page.getByRole('grid', { name: /Track list/i });
    await trackList
        .getByRole('row')
        .filter({ hasText: /MIDI/i })
        .first()
        .waitFor({ timeout: ADD_TRACK_STEP_TIMEOUT_MS });
}

const PANEL_OPEN_TIMEOUT_MS = 30_000;

type OpenBrowserInstrumentInput = {
    page: Page;
    /** The instrument card label, which is also its device-panel label. */
    instrument: string;
};

/**
 * Open an instrument's device panel from the Browser → Instruments tab, waiting
 * on the panel-mounted contract instead of a fixed sleep.
 *
 * Clicking an instrument card creates the track + device and mounts the
 * floating device editor. Under full-suite worker contention that mount can take
 * several seconds, so a hard `waitForTimeout` before asserting the panel's inner
 * controls flakes (the panel is not up yet at the fixed deadline). The card label
 * doubles as the panel label, so the panel's `Close <instrument>` control is a
 * uniform "panel is mounted" signal. Callers then assert the panel's own controls
 * with the default timeout, since by then the panel is present.
 */
export async function open_browser_instrument({ page, instrument }: OpenBrowserInstrumentInput): Promise<void> {
    const browser = page.getByRole('complementary', { name: 'Browser panel' });
    await browser.getByRole('tab', { name: 'Instruments', exact: true }).click();
    // The InstrumentCard is a real <button> (DawChooserCard) whose accessible
    // name begins with the instrument label, e.g. "Levain Orchestra …". Target it
    // by role + name-prefix, not a bare getByText: a text-node click can resolve
    // to a stray same-text node (a preset row, a prompt-context chip) under a
    // render race, whereas the card button is unambiguous.
    await browser.getByRole('button', { name: new RegExp(`^${instrument}`) }).click();
    await expect(page.getByRole('button', { name: `Close ${instrument}` })).toBeVisible({
        timeout: PANEL_OPEN_TIMEOUT_MS,
    });
}

/** Opens the Tempo popover from the BPM readout unless it is open, and gives the way to close it again. */
export async function open_tempo_popover(page: Page): Promise<{ close: () => Promise<void> }> {
    const trigger = page.getByTestId('transport-tempo');
    const tempo = page.getByRole('dialog', { name: 'Tempo', exact: true });
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
        await trigger.click();
    }
    await expect(tempo).toBeVisible();

    return {
        close: async () => {
            await trigger.click();
            await expect(tempo).toHaveCount(0);
        },
    };
}

/** Opens playback options and shows the clip browser inside them. */
export async function open_timeline_clips(page: Page): Promise<void> {
    await open_playback_options(page);
    await page.getByRole('button', { name: 'Clips in the Timeline' }).click();
}

/**
 * Opens the playback options popover unless it is open, and gives the way to close it again. It closes
 * by its own key: Escape would go to a punch field or the clip browser inside it first.
 */
export async function open_playback_options(page: Page): Promise<{ close: () => Promise<void> }> {
    const trigger = page.getByTestId('playback-options');
    const options = page.getByRole('dialog', { name: 'Playback options' });
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
        await trigger.click();
    }
    await expect(options).toBeVisible();

    return {
        close: async () => {
            await trigger.click();
            await expect(options).toHaveCount(0);
        },
    };
}

/**
 * Moves a device window to the top of its room with the title row's arrow keys. A window opens centred, so
 * until it is moved a resize from its foot stops short of the room's full height. In a 900px-tall viewport
 * that room is 756px, so a 760px window also needs a taller viewport.
 */
export async function raise_device_window(page: Page, device: string): Promise<void> {
    const move = page
        .getByRole('dialog', { name: device, exact: true })
        .getByRole('button', { name: `Move ${device} panel`, exact: true });

    // Ten pixels a press, stopping at the top: more presses than a 900px high page leaves room above a window.
    for (let press = 0; press < 30; press += 1) {
        await move.press('ArrowUp');
    }
}

/**
 * Selects a bottom dock tab by its name. At the 1280x720 window the last tabs can sit behind the "more"
 * key, so a tab that is not in the row is chosen from that key's menu.
 */
export async function select_dock_tab(page: Page, name: string): Promise<void> {
    const tablist = page.getByRole('tablist', { name: 'Bottom dock' });
    await expect(tablist).toBeVisible();
    const tab = tablist.getByRole('tab', { name, exact: true });
    if (await tab.isVisible()) {
        await tab.click();
    } else {
        await page.getByRole('button', { name: /more tabs?$/ }).click();
        await page.getByRole('menuitem', { name, exact: true }).click();
    }
    await expect(tab).toHaveAttribute('aria-selected', 'true');
}
