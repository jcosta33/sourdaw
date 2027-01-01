import { useState } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, describe, it, expect, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { SignalFlowSection } from '../SignalFlowSection';

import type { Track } from '../../../../models/TrackViewTypes';

const track = createTrack({ id: 't', name: 'Lead', kind: 'audio' });
const mockSelectTrack = vi.fn();

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return {
        ...actual,
        selectTrack: (trackId: string) => mockSelectTrack(trackId),
    };
});

vi.mock('#/modules/Routing/presentations/views', () => ({
    RoutingGraph: () => <div data-testid="routing-graph">Routing Graph</div>,
}));

const StatefulSignalFlow = ({ initial = false, target = track }: { initial?: boolean; target?: Track }) => {
    const [expanded, setExpanded] = useState(initial);
    return <SignalFlowSection track={target} expanded={expanded} onExpandedChange={setExpanded} />;
};

describe('SignalFlowSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
    });

    it('should render without crashing', () => {
        render(<StatefulSignalFlow />);
        expect(screen.getByText('Signal Flow')).toBeInTheDocument();
    });

    it('says at the row edge where the signal goes', () => {
        render(<StatefulSignalFlow />);
        expect(screen.getByRole('button', { name: 'Signal Flow to Master' })).toBeInTheDocument();
    });

    it('starts the header on the left edge rather than centring it', () => {
        render(<StatefulSignalFlow />);
        expect(screen.getByRole('button', { name: /^Signal Flow/ })).toHaveClass('justify-start');
    });

    it('keeps its chevron in a box of one width in both states', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button', { name: /^Signal Flow/ });
        expect(button.firstElementChild).toHaveClass('w-2.5');
        fireEvent.click(button);
        expect(button.firstElementChild).toHaveClass('w-2.5');
    });

    it('should render collapsed by default', () => {
        render(<StatefulSignalFlow />);
        expect(screen.queryByTestId('routing-graph')).not.toBeInTheDocument();
    });

    it('should expand when header is clicked', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button');
        fireEvent.click(button);
        expect(screen.getByTestId('routing-graph')).toBeInTheDocument();
    });

    it('should collapse when header is clicked again', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button');
        fireEvent.click(button);
        expect(screen.getByTestId('routing-graph')).toBeInTheDocument();
        fireEvent.click(button);
        expect(screen.queryByTestId('routing-graph')).not.toBeInTheDocument();
    });

    it('should toggle aria-expanded attribute', () => {
        render(<StatefulSignalFlow />);
        const button = screen.getByRole('button');
        expect(button).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(button);
        expect(button).toHaveAttribute('aria-expanded', 'true');
    });

    it('reports the toggled value to its owner and renders from the expanded prop', () => {
        const onExpandedChange = vi.fn();
        const { rerender } = render(
            <SignalFlowSection track={track} expanded={false} onExpandedChange={onExpandedChange} />
        );
        fireEvent.click(screen.getByRole('button'));
        expect(onExpandedChange).toHaveBeenCalledWith(true);
        expect(screen.queryByTestId('routing-graph')).not.toBeInTheDocument();
        rerender(<SignalFlowSection track={track} expanded onExpandedChange={onExpandedChange} />);
        expect(screen.getByTestId('routing-graph')).toBeInTheDocument();
    });

    describe('bus signal flow diagram', () => {
        const bus = createTrack({
            id: 'bus-1',
            name: 'Concrete Hall',
            kind: 'bus',
            color: '#c9a063',
            outputId: 'master',
        });
        const master = createTrack({ id: 'master-track', name: 'Master', kind: 'master', outputId: 'hw_out' });

        it('shows "to Master" on the fold row when no tracks feed the bus', () => {
            trackStore.set({ tracks: [bus, master], selectedTrackId: bus.id, ghostClips: [] });
            render(<StatefulSignalFlow target={bus} />);
            expect(screen.getByRole('button', { name: 'Signal Flow to Master' })).toBeInTheDocument();
        });

        it('shows "1 track in" when one track feeds the bus', () => {
            const clap = createTrack({
                id: 'clap',
                name: 'Clap',
                kind: 'audio',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            });
            trackStore.set({ tracks: [clap, bus, master], selectedTrackId: bus.id, ghostClips: [] });
            render(<StatefulSignalFlow target={bus} />);
            expect(screen.getByRole('button', { name: 'Signal Flow 1 track in' })).toBeInTheDocument();
        });

        it('renders send tracks with dB levels, direct-output feeders, current bus, and clickable nodes', () => {
            const clap = createTrack({
                id: 'clap',
                name: 'Clap',
                kind: 'audio',
                color: '#d97757',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: false }],
            });
            const bass = createTrack({
                id: 'bass',
                name: 'Rolling Bass',
                kind: 'midi',
                color: '#cc6699',
                outputId: 'bus-1',
            });
            trackStore.set({ tracks: [clap, bass, bus, master], selectedTrackId: bus.id, ghostClips: [] });

            render(<StatefulSignalFlow target={bus} initial />);

            expect(screen.getByRole('button', { name: 'Signal Flow 2 tracks in' })).toBeInTheDocument();
            expect(screen.getByTestId('bus-signal-flow')).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Clap -6.0 dB' })).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Rolling Bass Direct' })).toBeInTheDocument();

            const busNode = screen.getByRole('button', { name: 'Concrete Hall' });
            expect(busNode).toHaveAttribute('aria-current', 'location');

            fireEvent.click(screen.getByRole('button', { name: 'Clap -6.0 dB' }));
            expect(mockSelectTrack).toHaveBeenCalledWith('clap');

            fireEvent.click(screen.getByRole('button', { name: 'Rolling Bass Direct' }));
            expect(mockSelectTrack).toHaveBeenCalledWith('bass');

            fireEvent.click(screen.getByRole('button', { name: 'Master' }));
            expect(mockSelectTrack).toHaveBeenCalledWith('master-track');
        });

        it('renders a non-button output label when the output target is hardware output', () => {
            const hwBus = createTrack({ id: 'bus-hw', name: 'Cue Bus', kind: 'bus', outputId: 'hw_out' });
            trackStore.set({ tracks: [hwBus], selectedTrackId: hwBus.id, ghostClips: [] });

            render(<StatefulSignalFlow target={hwBus} initial />);

            expect(screen.getByText('Hardware output')).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: 'Hardware output' })).not.toBeInTheDocument();
        });
    });
});
