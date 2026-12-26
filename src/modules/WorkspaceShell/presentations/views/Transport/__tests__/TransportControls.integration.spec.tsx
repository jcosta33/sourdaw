import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, redo, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { defaultTransportState, getTransportHandlers } from '#/modules/Transport/useCases';

import { TransportControls } from '../TransportControls';

const defaultProps = {
    isPlaying: false,
    isRecording: false,
    isAudioRecording: false,
    isLooping: false,
    overdubEnabled: false,
    showOverdub: false,
    anyTrackArmed: false,
    metronomeEnabled: false,
    metronomeVolume: 0.8,
    punchInEnabled: false,
    countInEnabled: false,
    countInBars: 1,
};

function ConnectedTransportControls(): React.ReactElement {
    const transport = useStore(transportStore, defaultTransportState);
    return (
        <TransportControls
            {...defaultProps}
            isLooping={transport.isLooping}
            countInEnabled={transport.countInEnabled}
            countInBars={transport.countInBars}
        />
    );
}

function renderControls(props: Partial<typeof defaultProps> = {}): void {
    render(
        <TooltipProvider delayDuration={0}>
            <TransportControls {...defaultProps} {...props} />
        </TooltipProvider>
    );
}

describe('TransportControls command integration', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('transport controls integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        transportStore.set({ ...defaultTransportState, punchInEnabled: false });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('commits the Loop button through the command path and updates its pressed state', async () => {
        transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 8, isLooping: false });
        render(
            <TooltipProvider delayDuration={0}>
                <ConnectedTransportControls />
            </TooltipProvider>
        );

        await act(async () => {
            fireEvent.click(screen.getByLabelText('Loop'));
        });

        await waitFor(() => {
            expect(transportStore.value).toMatchObject({ loopStart: 0, loopEnd: 8, isLooping: true });
            expect(screen.getByLabelText('Loop')).toHaveAttribute('aria-pressed', 'true');
            expect(undoStore.value?.past).toHaveLength(1);
            expect(getCrdtDoc<{ transport?: unknown }>('root')?.transport).toMatchObject({
                loopStart: 0,
                loopEnd: 8,
                isLooping: true,
            });
        });

        await act(async () => {
            await undo();
        });
        await waitFor(() => expect(screen.getByLabelText('Loop')).toHaveAttribute('aria-pressed', 'false'));
    });

    it('creates one undoable action when clicked while stopped', async () => {
        renderControls();

        fireEvent.click(screen.getByLabelText('Punch in/out'));

        await waitFor(() => {
            expect(transportStore.value?.punchInEnabled).toBe(true);
            expect(undoStore.value?.past).toHaveLength(1);
        });
        await undo();
        expect(transportStore.value?.punchInEnabled).toBe(false);
    });

    it('records a count-in bar change from the control so undo restores it and redo reapplies it', async () => {
        transportStore.set({ ...defaultTransportState, countInEnabled: true, countInBars: 1 });
        render(
            <TooltipProvider delayDuration={0}>
                <ConnectedTransportControls />
            </TooltipProvider>
        );

        fireEvent.click(screen.getByRole('button', { name: 'Transport settings' }));
        await act(async () => {
            fireEvent.click(screen.getByLabelText('Count-in bars: 1. Click to cycle.'));
        });
        await waitFor(() => {
            expect(transportStore.value?.countInBars).toBe(2);
            expect(undoStore.value?.past).toHaveLength(1);
        });

        await act(async () => {
            await undo();
        });
        expect(transportStore.value?.countInBars).toBe(1);
        expect(screen.getByLabelText('Count-in bars: 1. Click to cycle.')).toBeInTheDocument();

        await act(async () => {
            await redo();
        });
        expect(transportStore.value?.countInBars).toBe(2);
    });

    it('changes neither project state nor history when clicked while busy', async () => {
        transportStore.set({ ...transportStore.value!, isPlaying: true });
        renderControls({ isPlaying: true });
        const punch = screen.getByLabelText('Punch in/out');

        expect(punch).toBeDisabled();
        fireEvent.click(punch);
        await Promise.resolve();

        expect(transportStore.value?.punchInEnabled).toBe(false);
        expect(undoStore.value?.past).toHaveLength(0);
        expect(undoStore.value?.future).toHaveLength(0);
    });
});
