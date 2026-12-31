import { type ReactElement, type ReactNode } from 'react';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { clipSelectionStore } from '#/modules/Arrangement/stores';
import { selectClip } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { useGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { useTracks } from '../../hooks/useTracks';
import { ClipView } from '../ClipView';

import { makeClip, makeTrack } from './clipViewTracks';

vi.mock('../../hooks/useTracks', () => ({ useTracks: vi.fn() }));

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    selectClip: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

// The editors draw on canvases this DOM has none of. The piano roll also draws the slot it is handed.
vi.mock('../ClipView/PianoRoll', () => ({
    PianoRoll: ({ editor }: { editor: { clipSlot: ReactNode } }) => editor.clipSlot,
}));
vi.mock('../ClipView/WaveformEditor', () => ({ WaveformEditor: () => null }));
vi.mock('../ClipView/AutomationLane', () => ({ AutomationLane: () => null }));

/** The clip editor beside the real shortcut layer. */
const ClipViewWithShortcuts = (): ReactElement => {
    useGlobalKeyboardShortcuts();
    return <ClipView />;
};

describe('ClipView, choosing a clip from the slot by pointer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each([
        { from: 'midi' as const, to: 'audio' as const },
        { from: 'audio' as const, to: 'midi' as const },
    ])('leaves Space to the transport after an $to clip is chosen from $from', async ({ from, to }) => {
        const verse = makeClip({ id: 'verse', name: 'Verse', type: from });
        const chorus = makeClip({ id: 'chorus', name: 'Chorus', type: to });
        clipSelectionStore.set({ selectedClipId: 'verse', selectedClipIds: [], marqueeSelection: null });
        vi.mocked(useTracks).mockReturnValue({
            tracks: [makeTrack({ id: 'track-1', kind: 'midi', clips: [verse, chorus] })],
            selectedTrackId: 'track-1',
        });
        vi.mocked(selectClip).mockImplementationOnce((clipId) => {
            clipSelectionStore.set({ ...clipSelectionStore.value!, selectedClipId: clipId });
        });
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        registerHandlerMap({
            togglePlayback: {
                executionKind: 'runtime',
                undoable: false,
                execute: () => {},
                describe: () => ({ label: 'togglePlayback' }),
            },
        });
        onTestFinished(() => {
            clearHandlerRegistry();
            projectStore.set(structuredClone(defaultProjectStoreState));
        });
        render(<ClipViewWithShortcuts />);

        fireEvent.pointerDown(screen.getByRole('button', { name: /^Verse / }), { pointerId: 1 });
        const menu = screen.getByRole('menu');
        await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
        const row = screen.getByRole('menuitemradio', { name: /^Chorus / });
        // A closed menu hands its focus back later, and says so on its own element when it does.
        const focusHandedBack = new Promise<void>((resolve) => {
            menu.addEventListener('focusScope.autoFocusOnUnmount', () => resolve(), { once: true });
        });
        fireEvent.pointerDown(row, { pointerId: 1 });
        fireEvent.pointerUp(row, { pointerId: 1 });
        fireEvent.click(row);
        await act(() => focusHandedBack);
        fireEvent.keyDown(document.activeElement ?? document.body, { key: ' ' });

        expect(screen.getByRole('button', { name: /^Chorus / })).toBeInTheDocument();
        expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({ type: 'togglePlayback' });
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });
});
