import { describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultTrackState } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';

vi.mock('../../../useCases/getAutomationStoreState', () => ({
    getAutomationStoreState: vi.fn(),
}));

vi.mock('../../../useCases/automation/addAutomationLane', () => ({
    addAutomationLane: vi.fn(),
}));

import { addAutomationLane } from '../../../useCases/automation/addAutomationLane';
import { setAutomationParameterRangeResolver } from '../../../useCases/automation/automationParameterRangeDependencies';
import { getAutomationStoreState } from '../../../useCases/getAutomationStoreState';
import { handleAddAutomationLane } from '../handleAddAutomationLane';

const mockedGetState = vi.mocked(getAutomationStoreState);
const mockedAddLane = vi.mocked(addAutomationLane);

function setState(lanes: Array<Record<string, unknown>> | null): void {
    if (lanes === null) {
        mockedGetState.mockReturnValue(null);
    } else {
        mockedGetState.mockReturnValue({ lanes } as never);
    }
}

beforeEach(() => {
    vi.clearAllMocks();
    setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: 't1', name: 'Track 1', kind: 'audio', withoutDefaultDevice: true })],
    });
    setState(null);
});

describe('handleAddAutomationLane — execute', () => {
    it('calls addAutomationLane with trackId, parameterId, parameterName, and generated laneId', async () => {
        const action = {
            type: 'addAutomationLane' as const,
            payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain', laneId: 'lane1' },
        };
        await handleAddAutomationLane.execute(action);
        expect(mockedAddLane).toHaveBeenCalledWith('t1', 'gain', 'Gain', 'lane1');
    });

    it('admits a send despite a colliding unavailable device parameter, but refuses missing sends and device targets', async () => {
        const source = {
            ...createTrack({ id: 't1', name: 'Source', kind: 'audio', withoutDefaultDevice: true }),
            devices: [
                { id: 'send', type: 'proof', name: 'Collision', bypassed: false, parameterValues: {} },
                { id: 'device-1', type: 'proof', name: 'Proof', bypassed: false, parameterValues: {} },
            ],
            sends: [{ busId: 'lim_lookahead', level: 0.5, preFader: false }],
        };
        const bus = createTrack({ id: 'lim_lookahead', name: 'Room', kind: 'bus' });
        setTrackStoreState({ ...defaultTrackState, tracks: [source, bus] });
        const action = {
            type: 'addAutomationLane' as const,
            payload: {
                trackId: 't1',
                parameterId: 'send:lim_lookahead',
                parameterName: 'Send: Room',
                laneId: 'lane-send',
            },
        };
        expect(
            getAutomationParameterUnavailableReason({ trackId: 't1', parameterTargetId: action.payload.parameterId })
        ).toContain('Lookahead');
        expect(handleAddAutomationLane.admitForwardDispatch?.(action)).toBeNull();
        expect(await handleAddAutomationLane.execute(action)).toEqual({ status: 'written' });
        expect(mockedAddLane).toHaveBeenCalledWith('t1', 'send:lim_lookahead', 'Send: Room', 'lane-send');

        setTrackStoreState({ ...defaultTrackState, tracks: [{ ...source, sends: [] }, bus] });
        expect(await handleAddAutomationLane.execute(action)).toMatchObject({ status: 'conflict' });

        const deviceAction = {
            ...action,
            payload: { ...action.payload, parameterId: 'device-1:lim_lookahead' },
        };
        expect(handleAddAutomationLane.admitForwardDispatch?.(deviceAction)).toContain('Lookahead');
        expect(await handleAddAutomationLane.execute(deviceAction)).toMatchObject({ status: 'conflict' });
    });

    it('generates a laneId when not provided', async () => {
        const action = {
            type: 'addAutomationLane' as const,
            payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain' },
        };
        await handleAddAutomationLane.execute(action);
        expect(mockedAddLane).toHaveBeenCalledTimes(1);
        const laneId = mockedAddLane.mock.calls[0]?.[3];
        expect(laneId).toMatch(/^auto-/);
    });

    it('persists the generated laneId on the action payload', async () => {
        const action = {
            type: 'addAutomationLane' as const,
            payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain' },
        } as {
            type: 'addAutomationLane';
            payload: { trackId: string; parameterId: string; parameterName: string; laneId?: string };
        };
        await handleAddAutomationLane.execute(action);
        expect(action.payload.laneId).toMatch(/^auto-/);
    });
});

describe('handleAddAutomationLane — isNoop', () => {
    it('returns false when store is null', () => {
        setState(null);
        expect(
            handleAddAutomationLane.isNoop!({
                type: 'addAutomationLane',
                payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain', laneId: 'l1' },
            })
        ).toBe(false);
    });

    it('returns false when no matching lane exists', () => {
        setState([{ id: 'other', trackId: 't1', parameterId: 'otherParam' }]);
        expect(
            handleAddAutomationLane.isNoop!({
                type: 'addAutomationLane',
                payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain', laneId: 'l1' },
            })
        ).toBe(false);
    });

    it('returns true when lane with same id exists', () => {
        setState([{ id: 'l1', trackId: 't1', parameterId: 'other' }]);
        expect(
            handleAddAutomationLane.isNoop!({
                type: 'addAutomationLane',
                payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain', laneId: 'l1' },
            })
        ).toBe(true);
    });

    it('returns true when lane with same trackId + parameterId exists (no clipId)', () => {
        setState([{ id: 'existing', trackId: 't1', parameterId: 'gain', clipId: undefined }]);
        expect(
            handleAddAutomationLane.isNoop!({
                type: 'addAutomationLane',
                payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain', laneId: 'new' },
            })
        ).toBe(true);
    });
});

describe('handleAddAutomationLane — describe', () => {
    it('returns label with parameter name', () => {
        setState(null);
        const result = handleAddAutomationLane.describe({
            type: 'addAutomationLane',
            payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Volume', laneId: 'l1' },
        });
        expect(result.label).toBe('Add automation: Volume');
    });

    it('returns inverse removeAutomationLane when not a noop', () => {
        setState(null);
        const result = handleAddAutomationLane.describe({
            type: 'addAutomationLane',
            payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain', laneId: 'l1' },
        });
        expect(result.inverseAction?.type).toBe('removeAutomationLane');
        expect((result.inverseAction as { payload: { laneId: string } }).payload.laneId).toBe('l1');
    });

    it('returns null inverse when noop (existing lane)', () => {
        setState([{ id: 'l1', trackId: 't1', parameterId: 'gain' }]);
        const result = handleAddAutomationLane.describe({
            type: 'addAutomationLane',
            payload: { trackId: 't1', parameterId: 'gain', parameterName: 'Gain', laneId: 'l1' },
        });
        expect(result.inverseAction).toBeUndefined();
    });
});
