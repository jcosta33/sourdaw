import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { trackStore } from '#/modules/Arrangement/stores';

import {
    crumbsNativeLifecycleStore,
    markCrumbsInstanceRestoreFailed,
} from '../../../stores/crumbsNativeLifecycleStore';
import {
    crumbsStore,
    ensureInstance,
    setActiveSample,
    setLoading,
    setReadingWaveform,
    setWaveformPeaks,
} from '../../../stores/crumbsStore';
import { CrumbsPanel } from '../CrumbsPanel';

import type { SampleMeta } from '../../../models/CrumbsTypes';

vi.mock('../../../useCases/positionTracking', () => ({ subscribeToPosition: () => () => undefined }));

const DEVICE = 'waveform-readout';
const MISSING = "The waveform can't be shown";
const SAMPLE: SampleMeta = {
    sampleId: 1,
    sampleRate: 48000,
    channels: 1,
    frameCount: 48000,
    durationSecs: 1,
    detectedRoot: 60,
    detectedBpm: null,
    category: 'tonal',
    filePath: '/loops/break.wav',
    fileName: 'break.wav',
};

beforeEach(() => {
    crumbsStore.set({});
    crumbsNativeLifecycleStore.set({});
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    ensureInstance(DEVICE);
});

describe('CrumbsPanel sample waveform readout', () => {
    it('says the waveform cannot be shown, without "Ready", for a sample that has no peaks', () => {
        setActiveSample(DEVICE, SAMPLE);

        render(<CrumbsPanel deviceId={DEVICE} />);

        expect(screen.getByText(MISSING)).toHaveAttribute('aria-live', 'polite');
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
        expect(screen.queryByText('Ready')).not.toBeInTheDocument();
    });

    it('waits for the load and the waveform read, then announces in a region already on screen', () => {
        setActiveSample(DEVICE, SAMPLE);
        setLoading(DEVICE, true);
        const { container } = render(<CrumbsPanel deviceId={DEVICE} />);
        const region = container.querySelector('.daw-screen [aria-live="polite"]');

        expect(screen.queryByText(MISSING)).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Loading...');

        act(() => {
            setLoading(DEVICE, false);
            setReadingWaveform(DEVICE, true);
        });
        expect(screen.queryByText(MISSING)).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Ready');

        act(() => {
            setReadingWaveform(DEVICE, false);
        });
        expect(screen.getByText(MISSING)).toBe(region);
    });

    it('reads "Ready", with no message, for a sample that has peaks', () => {
        setActiveSample(DEVICE, SAMPLE);
        setWaveformPeaks(DEVICE, [-0.5, 0.5]);

        render(<CrumbsPanel deviceId={DEVICE} />);

        expect(screen.getByRole('status')).toHaveTextContent('Ready');
        expect(screen.queryByText(MISSING)).not.toBeInTheDocument();
    });

    it('only prompts for a drop, beside "Ready", with no sample', () => {
        render(<CrumbsPanel deviceId={DEVICE} />);

        expect(screen.getByText('Drop a sample to begin')).toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('Ready');
        expect(screen.queryByText(MISSING)).not.toBeInTheDocument();
    });

    it('keeps every other status word beside the message', () => {
        setActiveSample(DEVICE, SAMPLE);
        markCrumbsInstanceRestoreFailed(DEVICE);

        render(<CrumbsPanel deviceId={DEVICE} />);

        expect(screen.getByRole('status')).toHaveTextContent('Engine unavailable');
        expect(screen.getByText(MISSING)).toBeInTheDocument();
    });
});
