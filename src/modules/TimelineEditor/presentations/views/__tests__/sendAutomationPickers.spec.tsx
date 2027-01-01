import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { addAutomationLane } from '#/modules/Automation/useCases';

import { AutomationBottomPanel } from '../AutomationBottomPanel';
import { TrackAutomationSection } from '../AutomationView/TrackAutomationSection';

describe('send automation pickers', () => {
    const previousTracks = trackStore.value;
    const previousAutomation = automationStore.value;

    beforeEach(() => {
        vi.stubGlobal(
            'ResizeObserver',
            class {
                observe(): void {}
                disconnect(): void {}
            }
        );
        automationStore.set({ lanes: [] });
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: 'source',
            tracks: [
                createTrack({ id: 'source', name: 'Guitar', kind: 'audio', withoutDefaultDevice: true }),
                createTrack({ id: 'room', name: 'Room', kind: 'bus' }),
            ],
        });
    });

    afterEach(() => {
        cleanup();
        if (previousTracks) {
            setTrackStoreState(previousTracks);
        }
        if (previousAutomation) {
            automationStore.set(previousAutomation);
        }
        vi.unstubAllGlobals();
    });

    it.each(['track', 'bottom'] as const)('updates the mounted %s picker as sends and lanes change', (surface) => {
        if (surface === 'track') {
            render(
                <TrackAutomationSection
                    trackId="source"
                    trackName="Guitar"
                    trackColor="#ffffff"
                    automationMode="read"
                    devices={[]}
                    pixelsPerBeat={12}
                    scrollX={0}
                    containerWidth={800}
                />
            );
        } else {
            render(<AutomationBottomPanel />);
        }
        if (surface === 'bottom') {
            const title = screen.getByText('No automation lanes yet');
            const emptyState = title.closest<HTMLElement>('.daw-empty-state-surface');
            if (!emptyState) {
                throw new Error('Missing empty automation state');
            }
            fireEvent.click(within(emptyState).getByRole('button', { name: 'Add Lane' }));
        } else {
            fireEvent.click(screen.getByRole('button', { name: 'Add Lane' }));
        }
        expect(screen.queryByRole('button', { name: 'Send: Room' })).not.toBeInTheDocument();

        const state = trackStore.value!;
        const [source, bus] = state.tracks;
        if (!source || !bus) {
            throw new Error('Missing source or bus');
        }
        act(() => {
            setTrackStoreState({
                ...state,
                tracks: [{ ...source, sends: [{ busId: bus.id, level: 0.5, preFader: false }] }, bus],
            });
        });
        expect(screen.getByRole('button', { name: 'Send: Room' })).toBeInTheDocument();

        const withSend = trackStore.value!;
        act(() => {
            setTrackStoreState({
                ...withSend,
                tracks: [withSend.tracks[0]!, { ...bus, name: 'Hall' }],
            });
        });
        expect(screen.getByRole('button', { name: 'Send: Hall' })).toBeInTheDocument();
        act(() => addAutomationLane('source', 'send:room', 'Send: Hall'));
        expect(screen.queryByRole('button', { name: 'Send: Hall' })).not.toBeInTheDocument();
        act(() => {
            automationStore.set({ lanes: [] });
            setTrackStoreState(state);
        });
        expect(screen.queryByRole('button', { name: 'Send: Hall' })).not.toBeInTheDocument();
    });
});
