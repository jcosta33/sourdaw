import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultPluginGuiState, pluginGuiStore } from '../../../stores/pluginGuiStore';
import { closePluginGui } from '../closePluginGui';
import { openPluginGui } from '../openPluginGui';
import { pluginGuiOpenAttempts, pluginGuiShownWindowLabels } from '../pluginGuiState';
import { serializePluginLifecycle } from '../serializePluginLifecycle';

import type { PluginGuiClosed, PluginGuiInfo } from '../../../repositories/pluginBridge/types';

// Integration across the real open/close use cases down to the IPC repository
// boundary, which is mocked. What it pins is the editor's open state: the rack's
// control is a truthful toggle only if every way an editor can open or close —
// including the OS closing its window with nothing asking — leaves the same
// record behind.
const mocks = vi.hoisted(() => ({
    openGuiRepo: vi.fn<(instanceId: string) => Promise<PluginGuiInfo>>(),
    closeGuiRepo: vi.fn<(instanceId: string) => Promise<void>>(),
    subscribeGuiClosed: vi.fn<(handler: (closed: PluginGuiClosed) => void) => Promise<() => void>>(),
    warn: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('../../../repositories/pluginBridge/openPluginGui', () => ({ openPluginGui: mocks.openGuiRepo }));
vi.mock('../../../repositories/pluginBridge/closePluginGui', () => ({ closePluginGui: mocks.closeGuiRepo }));
vi.mock('../../../repositories/pluginBridge/onPluginGuiClosed', () => ({
    onPluginGuiClosed: mocks.subscribeGuiClosed,
}));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: mocks.warn } }));

/**
 * The handler the single live subscription installed. Captured rather than
 * re-created per test because `watchPluginGuiClosed` keeps one process-wide
 * subscription, which the last test asserts.
 */
let reportGuiClosed: ((closed: PluginGuiClosed) => void) | null = null;

/**
 * Subscriptions started over the whole file, counted outside the mock so
 * `clearAllMocks` cannot reset it: the property under test is that one
 * subscription serves the process, which is only visible across tests.
 */
let subscriptionsStarted = 0;

const openedGui: PluginGuiInfo = {
    has_gui: true,
    is_open: true,
    width: 800,
    height: 600,
    window_label: 'window-1',
};
const reopenedGui: PluginGuiInfo = { ...openedGui, window_label: 'window-2' };

describe('plugin editor open state', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        pluginGuiStore.set(defaultPluginGuiState);
        pluginGuiOpenAttempts.clear();
        pluginGuiShownWindowLabels.clear();
        mocks.openGuiRepo.mockResolvedValue(openedGui);
        mocks.closeGuiRepo.mockResolvedValue(undefined);
        mocks.subscribeGuiClosed.mockImplementation((handler) => {
            subscriptionsStarted++;
            reportGuiClosed = handler;
            return Promise.resolve(() => {});
        });
    });

    it('records an editor that opened, so the control can offer to close it', async () => {
        await openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });
    });

    it('records the editor closed once the app closes it', async () => {
        await openPluginGui('inst-1');

        await closePluginGui('inst-1');

        expect(mocks.closeGuiRepo).toHaveBeenCalledWith('inst-1');
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
    });

    /**
     * The window belongs to the OS, and a title-bar close reaches this side only
     * as an event. Without it the control goes on offering to close a window
     * that is already gone, and the reopen it would then refuse.
     */
    it('records the editor closed when the OS ended its window', async () => {
        await openPluginGui('inst-1');
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });

        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });

        await vi.waitFor(() => {
            expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
        });
    });

    /**
     * The open's answer can still be on its way back when the user closes the
     * window it describes. That late completion must not mark the editor open
     * over the OS-close report: both are operations on the same editor, and the
     * report was issued after the open.
     */
    it('keeps a late open answer from marking an editor the OS already closed as open', async () => {
        const openArrival = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValue(openArrival.promise);

        const opening = openPluginGui('inst-1');
        // The OS can close only the window this open created, so the report
        // belongs after the open has reached its host and is awaiting the answer.
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(1);
        });
        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });
        openArrival.resolve(openedGui);
        await opening;

        await vi.waitFor(() => {
            expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
        });
    });

    /**
     * The close report must not outlast a reopen the user issued after it.
     */
    it('lets a reopen issued after the OS close be the last word', async () => {
        const openArrival = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValueOnce(openArrival.promise);

        const opening = openPluginGui('inst-1');
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(1);
        });
        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });
        openArrival.resolve(openedGui);
        await opening;

        // The late answer belongs to the window the OS closed and must not
        // bring it back; the first open's record ends closed.
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });

        mocks.openGuiRepo.mockResolvedValueOnce(reopenedGui);
        const reopening = openPluginGui('inst-1');
        await reopening;

        expect(mocks.openGuiRepo).toHaveBeenCalledTimes(2);
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });
    });

    /**
     * The close report is about the window the OS closed. An open the user had
     * already issued but that is still waiting its turn runs after that close
     * and creates a new window, so the report must not record it closed.
     */
    it('keeps an open queued before the OS close as the editor that is left open', async () => {
        const firstArrival = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValueOnce(firstArrival.promise);
        mocks.openGuiRepo.mockResolvedValueOnce(reopenedGui);

        const first = openPluginGui('inst-1');
        const second = openPluginGui('inst-1');
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(1);
        });
        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });
        // Drain the queue through a no-op scheduled after the report, so a
        // report wrongly queued behind the second open has run by the assert.
        const reportTurnDrained = serializePluginLifecycle('inst-1', () => Promise.resolve());
        firstArrival.resolve(openedGui);
        await first;
        await second;
        await reportTurnDrained;

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });
    });

    /**
     * The report names the window the OS closed. A queued open that has started
     * its own window by then is not that window, even though its answer is still
     * in flight; this report must not mark the new editor closed.
     */
    it('keeps the new editor open when the previous window closes while its reopen is in flight', async () => {
        const firstArrival = Promise.withResolvers<PluginGuiInfo>();
        const secondArrival = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValueOnce(firstArrival.promise);
        mocks.openGuiRepo.mockReturnValueOnce(secondArrival.promise);

        const opening = openPluginGui('inst-1');
        const reopening = openPluginGui('inst-1');
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(1);
        });
        firstArrival.resolve(openedGui);
        await opening;
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(2);
        });

        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });
        secondArrival.resolve(reopenedGui);
        await reopening;

        expect(mocks.openGuiRepo).toHaveBeenCalledTimes(2);
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });
    });

    /**
     * A's close report can lose to B's stale-record retirement in the native
     * host and emit nothing, so a shown label can still name A while B is
     * opening. If the OS closes B before B's answer arrives, this report is
     * filed against the attempt but the shown-label guard ignores it because it
     * names B, not A. The late answer is then the only evidence that B ended.
     */
    it('records the editor closed when the OS ends the window whose open answer is outstanding', async () => {
        const arrival = Promise.withResolvers<PluginGuiInfo>();

        await openPluginGui('inst-1');
        expect(pluginGuiShownWindowLabels.get('inst-1')).toBe(openedGui.window_label);

        mocks.openGuiRepo.mockReturnValueOnce(arrival.promise);
        const reopening = openPluginGui('inst-1');
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(2);
        });

        reportGuiClosed?.({ instance_id: 'inst-1', window_label: reopenedGui.window_label });
        arrival.resolve(reopenedGui);
        await reopening;

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
        expect(pluginGuiShownWindowLabels.get('inst-1')).toBeUndefined();
    });

    /**
     * A report for an older window can arrive after a newer editor is already
     * recorded; it must not take that live editor's open state.
     */
    it('ignores an older window close reported after a newer editor opened', async () => {
        const firstArrival = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValueOnce(firstArrival.promise);
        mocks.openGuiRepo.mockResolvedValueOnce(reopenedGui);

        const opening = openPluginGui('inst-1');
        const reopening = openPluginGui('inst-1');
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(1);
        });
        firstArrival.resolve(openedGui);
        await opening;
        await reopening;
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });

        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });
    });

    it('leaves other instances alone when one editor is closed by the OS', async () => {
        await openPluginGui('inst-1');
        await openPluginGui('inst-2');

        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });

        await vi.waitFor(() => {
            expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
        });
        expect(pluginGuiStore.value?.byInstanceId['inst-2']).toEqual({ isOpen: true });
    });

    /**
     * A genuine open failure destroyed the window it had tried to create on the
     * native side before giving up, so "still closed" is what is there.
     */
    it('keeps the host refusal against the instance whose editor would not open', async () => {
        mocks.openGuiRepo.mockRejectedValue(new Error('Plugin does not support GUI'));

        await openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({
            isOpen: false,
            error: 'Plugin does not support GUI',
        });
    });

    /**
     * The native host refuses an open whose editor already has a live window and
     * leaves that window up, so the refusal is the proof the editor is open.
     * Recording it as closed would strand the rack's toggle offering an open the
     * host refuses forever.
     */
    it('records an already-open refusal as an editor that is open', async () => {
        mocks.openGuiRepo.mockRejectedValue(new Error('Plugin GUI is already open'));

        await openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({
            isOpen: true,
            error: 'Plugin GUI is already open',
        });
    });

    /**
     * A refusal names no window, so it cannot prove an editor survived an OS
     * close reported while this attempt was waiting for the host.
     */
    it('keeps a late already-open refusal from overriding the OS close that preceded it', async () => {
        const refusal = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValueOnce(refusal.promise);

        const opening = openPluginGui('inst-1');
        await vi.waitFor(() => {
            expect(mocks.openGuiRepo).toHaveBeenCalledTimes(1);
        });
        reportGuiClosed?.({ instance_id: 'inst-1', window_label: openedGui.window_label });
        refusal.reject(new Error('Plugin GUI is already open'));
        await opening;

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
    });

    /**
     * A double-click issues two opens against one window label. The queue runs
     * them in order, the first opens the window, and the second comes back
     * refused as already open — the record that refusal leaves must be one
     * window shown as open, so the next click closes it.
     */
    it('leaves a double-clicked open as one editor the next click can close', async () => {
        const firstOpenInFlight = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValueOnce(firstOpenInFlight.promise);
        mocks.openGuiRepo.mockRejectedValueOnce(new Error('Plugin GUI is already open'));

        const firstClick = openPluginGui('inst-1');
        const secondClick = openPluginGui('inst-1');

        // The window exists only once the first open's answer lands.
        firstOpenInFlight.resolve(openedGui);
        await firstClick;
        await secondClick;

        expect(mocks.openGuiRepo).toHaveBeenCalledTimes(2);
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({
            isOpen: true,
            error: 'Plugin GUI is already open',
        });

        await closePluginGui('inst-1');

        expect(mocks.closeGuiRepo).toHaveBeenCalledWith('inst-1');
        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
    });

    /**
     * A close that failed left the window on screen. Recording it as closed
     * would leave a control offering to open an editor that is already up, and
     * the host refuses that with "already open".
     */
    it('keeps the editor open when the close was refused', async () => {
        await openPluginGui('inst-1');
        mocks.closeGuiRepo.mockRejectedValue(new Error('control path timed out'));

        await closePluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({
            isOpen: true,
            error: 'control path timed out',
        });
    });

    it('clears an earlier refusal once the editor does open', async () => {
        mocks.openGuiRepo.mockRejectedValueOnce(new Error('Plugin GUI is already open'));
        await openPluginGui('inst-1');

        await openPluginGui('inst-1');

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: true });
    });

    /**
     * The rack's control has no pending state, so a double-click issues two
     * calls against one window. Run concurrently they race: the close's IPC
     * answers while the open is still in flight, the open's record lands last,
     * and the store claims an editor is open that was just closed.
     */
    it('settles two overlapping editor calls in the order they were issued', async () => {
        const openArrival = Promise.withResolvers<PluginGuiInfo>();
        mocks.openGuiRepo.mockReturnValue(openArrival.promise);

        const opening = openPluginGui('inst-1');
        const closing = closePluginGui('inst-1');

        expect(mocks.closeGuiRepo).not.toHaveBeenCalled();

        openArrival.resolve(openedGui);
        await opening;
        await closing;

        expect(pluginGuiStore.value?.byInstanceId['inst-1']).toEqual({ isOpen: false });
    });

    it('subscribes to OS-initiated closes exactly once however many editors open', async () => {
        await openPluginGui('inst-1');
        await openPluginGui('inst-2');
        await openPluginGui('inst-3');

        expect(subscriptionsStarted).toBe(1);
    });
});
