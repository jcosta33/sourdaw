import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { executeUserAppAction } from '#/modules/Command/useCases';
import { defaultTransportState } from '#/modules/Transport/stores';

import { definePunchRegion } from '../../../useCases/punchRecording/definePunchRegion';
import { setPostRoll } from '../../../useCases/punchRecording/setPostRoll';
import { setPreRoll } from '../../../useCases/punchRecording/setPreRoll';
import { togglePunchRecording } from '../../../useCases/punchRecording/togglePunchRecording';
import { PunchRecordingControls } from '../PunchRecordingControls';

import type { TransportState } from '#/modules/Transport/stores';
import type { BackgroundCapture, PunchRecordingState } from '../../../stores/punchRecordingStore';

// Mock the mutation use cases so we assert callback wiring without undo/CRDT coupling.
vi.mock('../../../useCases/punchRecording/togglePunchRecording', () => ({
    togglePunchRecording: vi.fn(),
}));
vi.mock('../../../useCases/punchRecording/definePunchRegion', () => ({
    definePunchRegion: vi.fn(),
}));
vi.mock('../../../useCases/punchRecording/setPreRoll', () => ({
    setPreRoll: vi.fn(),
}));
vi.mock('../../../useCases/punchRecording/setPostRoll', () => ({
    setPostRoll: vi.fn(),
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppAction: vi.fn(),
}));

// useStore returns the defaultValue arg when no real store is wired. We hijack it
// to return seeded punch + transport state so computed render values are real.
let punchState: PunchRecordingState;
let transportState: TransportState;
vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn((_store: unknown, defaultValue: unknown) => {
        // The stores are passed positionally; distinguish them by the shape of the default value.
        if (defaultValue && typeof defaultValue === 'object' && 'captures' in defaultValue) {
            return punchState;
        }
        if (defaultValue && typeof defaultValue === 'object' && 'changes' in defaultValue) {
            return defaultValue;
        }
        return transportState;
    }),
}));

const capture = (overrides: Partial<BackgroundCapture> = {}): BackgroundCapture => ({
    id: 'cap-1',
    trackId: 'track-1',
    startBeat: 0,
    endBeat: 32,
    recording: false,
    punchRegions: [],
    ...overrides,
});

function renderUi(): void {
    render(<PunchRecordingControls />);
}

const punchIn = (): HTMLElement => screen.getByLabelText('Punch-in position in bars and beats');
const punchOut = (): HTMLElement => screen.getByLabelText('Punch-out position in bars and beats');

describe('PunchRecordingControls', () => {
    beforeEach(() => {
        punchState = {
            captures: [],
            defaultPreRoll: 4,
            defaultPostRoll: 2,
            defaultCrossfade: 0.25,
            enabled: false,
        };
        transportState = { ...defaultTransportState, punchInBeat: 4, punchOutBeat: 16 };
        vi.clearAllMocks();
    });

    describe('background-capture tick row', () => {
        it('is named Background Capture and not pressed while capture is off', () => {
            renderUi();
            const row = screen.getByRole('button', { name: 'Background Capture' });
            expect(row.getAttribute('aria-pressed')).toBe('false');
        });

        it('is named Background Capture and pressed while capture is on', () => {
            punchState.enabled = true;
            renderUi();
            const row = screen.getByRole('button', { name: 'Background Capture' });
            expect(row.getAttribute('aria-pressed')).toBe('true');
        });

        it('calls togglePunchRecording when the row is clicked', () => {
            renderUi();
            fireEvent.click(screen.getByRole('button', { name: 'Background Capture' }));
            expect(togglePunchRecording).toHaveBeenCalledTimes(1);
        });
    });

    describe('punch fields', () => {
        it('shows In and Out as bars and beats, Pre and Post as beats', () => {
            renderUi();
            expect(punchIn()).toHaveValue('2.1');
            expect(punchOut()).toHaveValue('5.1');
            expect(screen.getByLabelText('Pre-roll in beats')).toHaveValue(4);
            expect(screen.getByLabelText('Post-roll in beats')).toHaveValue(2);
        });

        it('commits the In field to setPunchIn on blur', () => {
            renderUi();
            fireEvent.change(punchIn(), { target: { value: '3.2' } });
            fireEvent.blur(punchIn());
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'setPunchIn',
                payload: { beat: 9 },
            });
        });

        it('commits the Out field to setPunchOut on Enter', () => {
            renderUi();
            fireEvent.change(punchOut(), { target: { value: '7.1' } });
            fireEvent.keyDown(punchOut(), { key: 'Enter' });
            fireEvent.blur(punchOut());
            expect(executeUserAppAction).toHaveBeenCalledExactlyOnceWith({
                type: 'setPunchOut',
                payload: { beat: 24 },
            });
        });

        it.each(['-10', 'abc', '0.1', '2', '2.5', '2.0', ''])(
            'writes nothing for %o in the In field and shows the stored position again',
            (text) => {
                renderUi();
                fireEvent.change(punchIn(), { target: { value: text } });
                fireEvent.blur(punchIn());
                expect(executeUserAppAction).not.toHaveBeenCalled();
                expect(punchIn()).toHaveValue('2.1');
            }
        );

        it('clamps a below-zero Pre to 0 and writes nothing for an emptied Post', () => {
            renderUi();
            const pre = screen.getByLabelText('Pre-roll in beats');
            fireEvent.change(pre, { target: { value: '-10' } });
            fireEvent.blur(pre);
            expect(setPreRoll).toHaveBeenCalledExactlyOnceWith(0);

            const post = screen.getByLabelText('Post-roll in beats');
            fireEvent.change(post, { target: { value: '' } });
            fireEvent.blur(post);
            expect(setPostRoll).not.toHaveBeenCalled();
        });

        it('commits the Pre field to setPreRoll and Post to setPostRoll', () => {
            renderUi();
            const pre = screen.getByLabelText<HTMLInputElement>('Pre-roll in beats');
            fireEvent.change(pre, { target: { value: '8' } });
            fireEvent.blur(pre);
            expect(setPreRoll).toHaveBeenCalledWith(8);

            const post = screen.getByLabelText<HTMLInputElement>('Post-roll in beats');
            fireEvent.change(post, { target: { value: '3' } });
            fireEvent.blur(post);
            expect(setPostRoll).toHaveBeenCalledWith(3);
        });
    });

    describe('Mark region button', () => {
        it('is disabled when there is no active capture', () => {
            renderUi();
            const mark = screen.getByRole('button', { name: 'Mark punch region from current capture' });
            expect(mark).toBeDisabled();
        });

        it('is enabled when a capture is recording', () => {
            punchState.captures = [capture({ id: 'cap-1', recording: true })];
            renderUi();
            const mark = screen.getByRole('button', { name: 'Mark punch region from current capture' });
            expect(mark).not.toBeDisabled();
        });

        it('calls definePunchRegion with the active capture id and current punch beats', () => {
            punchState.captures = [capture({ id: 'cap-1', recording: true })];
            transportState = { ...defaultTransportState, punchInBeat: 4, punchOutBeat: 16 };
            renderUi();
            fireEvent.click(screen.getByRole('button', { name: 'Mark punch region from current capture' }));
            expect(definePunchRegion).toHaveBeenCalledWith('cap-1', 4, 16);
        });

        it('selects the recording capture over non-recording ones for the active capture', () => {
            punchState.captures = [
                capture({ id: 'cap-idle', recording: false }),
                capture({ id: 'cap-live', recording: true }),
            ];
            renderUi();
            fireEvent.click(screen.getByRole('button', { name: 'Mark punch region from current capture' }));
            expect(definePunchRegion).toHaveBeenCalledWith('cap-live', 4, 16);
        });
    });
});
