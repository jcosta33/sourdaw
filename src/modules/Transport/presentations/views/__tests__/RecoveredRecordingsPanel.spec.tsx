import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    defaultRecoveredRecordingsStoreState,
    type RecoverableRecordingTakeItem,
    recoveredRecordingsStore,
} from '../../../stores/recoveredRecordingsStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { defaultTransportState, transportStore } from '../../../stores/transportStore';
import { discardRecoveredRecordingTake } from '../../../useCases/transportControls/discardRecoveredRecordingTake';
import { recoverCrashedRecording } from '../../../useCases/transportControls/recoverCrashedRecording';
import { RecoveredRecordingsPanel } from '../RecoveredRecordingsPanel';

vi.mock('../../../useCases/transportControls/recoverCrashedRecording', () => ({
    recoverCrashedRecording: vi.fn(),
}));
vi.mock('../../../useCases/transportControls/discardRecoveredRecordingTake', () => ({
    discardRecoveredRecordingTake: vi.fn(),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

function makeTake(overrides: Partial<RecoverableRecordingTakeItem> = {}): RecoverableRecordingTakeItem {
    return {
        version: 1,
        takeId: 'take-1',
        tempFile: 'rec-tmp-take-1.pcm',
        projectId: 'project-1',
        trackId: 'track-1',
        trackName: 'Lead Vocal',
        startBeat: 4,
        sampleRate: 48_000,
        channelCount: 1,
        latencySeconds: 0.01,
        startedAtMs: 1_700_000_000_000,
        source: 'arrangement',
        frameCount: 48_000 * 65,
        durationSeconds: 65,
        byteLength: 58 + 48_000 * 65 * 4,
        ...overrides,
    };
}

function makeAudioTrack(id: string, name: string): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#3b82f6',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

describe('RecoveredRecordingsPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        recoveredRecordingsStore.set(defaultRecoveredRecordingsStoreState);
        trackStore.set(defaultTrackState);
        transportStore.set(defaultTransportState);
        timeSignatureMapStore.set({ changes: [] });
        vi.mocked(recoverCrashedRecording).mockResolvedValue(true);
        vi.mocked(discardRecoveredRecordingTake).mockResolvedValue(true);
    });

    afterEach(() => {
        cleanup();
        recoveredRecordingsStore.set(defaultRecoveredRecordingsStoreState);
        trackStore.set(defaultTrackState);
    });

    it('renders nothing when no unfinished recordings exist', () => {
        const { container } = render(<RecoveredRecordingsPanel />);
        expect(container).toBeEmptyDOMElement();
        expect(screen.queryByRole('button')).toBeNull();
    });

    it('renders trigger label and opens popover showing track name, position, duration, and controls', async () => {
        trackStore.set({ ...defaultTrackState, tracks: [makeAudioTrack('track-1', 'Live Vocals')] });
        recoveredRecordingsStore.set({
            projectId: 'project-1',
            takes: [
                makeTake({ takeId: 'take-1', trackId: 'track-1', startBeat: 4, durationSeconds: 65 }),
                makeTake({
                    takeId: 'take-2',
                    trackId: 'missing-track',
                    trackName: 'Guitar',
                    startBeat: 8,
                    durationSeconds: 5,
                }),
            ],
        });

        render(<RecoveredRecordingsPanel />);

        const trigger = screen.getByRole('button', { name: '2 unfinished recordings — show details' });
        expect(trigger.textContent).toBe('2 unfinished recordings');
        expect(screen.queryByRole('dialog')).toBeNull();

        fireEvent.click(trigger);

        const dialog = screen.getByRole('dialog', { name: 'Unfinished recordings' });
        const items = screen.getAllByRole('listitem');
        expect(items).toHaveLength(2);
        expect(items[0]?.textContent).toContain('Live Vocals');
        expect(items[0]?.textContent).toContain('2.1.1');
        expect(items[0]?.textContent).toContain('1:05');
        expect(items[1]?.textContent).toContain('Guitar (new track)');
        expect(items[1]?.textContent).toContain('3.1.1');
        expect(items[1]?.textContent).toContain('0:05');
        expect(dialog).toBeInTheDocument();

        const recoverButtons = screen.getAllByRole('button', { name: 'Recover' });
        const discardButtons = screen.getAllByRole('button', { name: 'Discard' });

        fireEvent.click(recoverButtons[0]!);
        await waitFor(() => expect(recoverCrashedRecording).toHaveBeenCalledExactlyOnceWith('take-1'));

        fireEvent.click(discardButtons[1]!);
        await waitFor(() => expect(discardRecoveredRecordingTake).toHaveBeenCalledExactlyOnceWith('take-2'));
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('uses singular trigger copy for 1 take and warns when discard finds the take locked', async () => {
        recoveredRecordingsStore.set({
            projectId: 'project-1',
            takes: [makeTake({ takeId: 'take-1', trackId: 'missing', trackName: null })],
        });
        vi.mocked(discardRecoveredRecordingTake).mockResolvedValueOnce(false);

        render(<RecoveredRecordingsPanel />);
        fireEvent.click(screen.getByRole('button', { name: '1 unfinished recording — show details' }));

        expect(screen.getByRole('listitem').textContent).toContain('Recovered Audio (new track)');
        fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith(
                'This recording is currently in use by another tab and cannot be discarded.',
                'warning'
            )
        );
    });
});
