import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const capability = vi.hoisted(() => ({
    hasMidiInput: true,
    degradations: [] as { feature: 'midi-input'; reason: 'api-absent'; message: string }[],
}));
vi.mock('#/utils/platformCapabilities', () => ({
    getPlatformCapabilities: () => capability,
}));

import { midiLearnStore, type MidiLearnState } from '../../../stores/midiLearnStore';
import { removeMapping } from '../../../useCases/midiLearn/removeMapping';
import { startMidiLearn } from '../../../useCases/midiLearn/startMidiLearn';
import { stopMidiLearn } from '../../../useCases/midiLearn/stopMidiLearn';
import { MidiLearnRotaryKnob } from '../MidiLearnRotaryKnob';

const baseMidiState: MidiLearnState = {
    mappingsSchemaVersion: 1,
    mappings: [],
    isLearning: false,
    learningTarget: null,
};

vi.mock('../../../useCases/midiLearn/startMidiLearn', () => ({
    startMidiLearn: vi.fn(),
}));

vi.mock('../../../useCases/midiLearn/stopMidiLearn', () => ({
    stopMidiLearn: vi.fn(),
}));

vi.mock('../../../useCases/midiLearn/removeMapping', () => ({
    removeMapping: vi.fn(),
}));

const getRoot = (container: HTMLElement): HTMLElement => {
    const root = container.firstElementChild;
    if (!(root instanceof HTMLElement)) {
        throw new TypeError('Expected a MidiLearnRotaryKnob root');
    }
    return root;
};

describe('MidiLearnRotaryKnob', () => {
    beforeEach(() => {
        capability.hasMidiInput = true;
        capability.degradations = [];
        midiLearnStore.set({ ...baseMidiState });
        vi.mocked(startMidiLearn).mockClear();
        vi.mocked(stopMidiLearn).mockClear();
        vi.mocked(removeMapping).mockClear();
    });

    it('projects the active MIDI learn state onto the matching target', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: {
                targetType: 'fermenterGlobalParam',
                paramId: 'cutoff',
            },
        });

        const { container } = render(<MidiLearnRotaryKnob value={50} onChange={vi.fn()} paramId="cutoff" />);

        expect(container.querySelector('.border-dashed')).toBeInTheDocument();
    });

    it('projects an existing mapping onto the matching target', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'mapping-1',
                    channel: 1,
                    cc: 74,
                    targetType: 'deviceParam',
                    trackId: 'track-1',
                    deviceId: 'device-1',
                    paramId: 'cutoff',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            isLearning: false,
            learningTarget: null,
        });

        const { container } = render(
            <MidiLearnRotaryKnob
                value={50}
                onChange={vi.fn()}
                paramId="cutoff"
                targetType="deviceParam"
                trackId="track-1"
                deviceId="device-1"
            />
        );

        expect(container.querySelector('.size-2.rounded-full')).toBeInTheDocument();
    });

    it('keeps title unchanged when a single mapping exists', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'mapping-1',
                    channel: 0,
                    cc: 71,
                    targetType: 'deviceParam',
                    trackId: 'track-1',
                    deviceId: 'device-1',
                    paramId: 'cutoff',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            isLearning: false,
            learningTarget: null,
        });

        const { container } = render(
            <MidiLearnRotaryKnob
                value={50}
                onChange={vi.fn()}
                paramId="cutoff"
                targetType="deviceParam"
                trackId="track-1"
                deviceId="device-1"
                title="Frequency"
            />
        );

        expect(getRoot(container)).toHaveAttribute('title', 'Frequency');
    });

    it('discloses all active mappings in title with props.title and unavailable reason for 2+ mappings', () => {
        capability.hasMidiInput = false;
        capability.degradations = [
            { feature: 'midi-input', reason: 'api-absent', message: 'MIDI input is unavailable' },
        ];
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'mapping-1',
                    channel: 0,
                    cc: 71,
                    targetType: 'deviceParam',
                    trackId: 'track-1',
                    deviceId: 'device-1',
                    paramId: 'cutoff',
                    minValue: 0,
                    maxValue: 1,
                },
                {
                    id: 'mapping-2',
                    channel: 0,
                    cc: 72,
                    targetType: 'deviceParam',
                    trackId: 'track-1',
                    deviceId: 'device-1',
                    paramId: 'cutoff',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            isLearning: false,
            learningTarget: null,
        });

        const { container } = render(
            <MidiLearnRotaryKnob
                value={50}
                onChange={vi.fn()}
                paramId="cutoff"
                targetType="deviceParam"
                trackId="track-1"
                deviceId="device-1"
                title="Frequency"
            />
        );

        expect(container.querySelector('.size-2.rounded-full')).toBeInTheDocument();
        expect(getRoot(container)).toHaveAttribute(
            'title',
            'Frequency — 2 controls: MIDI CC 71 (ch 1), MIDI CC 72 (ch 1) — MIDI input is unavailable'
        );
    });

    it('does not project another target with the same parameter id', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'mapping-1',
                    channel: 1,
                    cc: 74,
                    targetType: 'deviceParam',
                    trackId: 'track-1',
                    deviceId: 'device-1',
                    paramId: 'cutoff',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            isLearning: true,
            learningTarget: {
                targetType: 'deviceParam',
                trackId: 'track-1',
                deviceId: 'device-1',
                paramId: 'cutoff',
            },
        });

        const { container } = render(
            <MidiLearnRotaryKnob
                value={50}
                onChange={vi.fn()}
                paramId="cutoff"
                targetType="deviceParam"
                trackId="track-2"
                deviceId="device-2"
            />
        );

        expect(container.querySelector('.border-dashed')).not.toBeInTheDocument();
        expect(container.querySelector('.size-2.rounded-full')).not.toBeInTheDocument();
    });

    it('starts MIDI learn from the context menu with the target identity', () => {
        const { container } = render(
            <MidiLearnRotaryKnob
                value={50}
                onChange={vi.fn()}
                paramId="cutoff"
                targetType="deviceParam"
                trackId="track-1"
                deviceId="device-1"
            />
        );

        fireEvent.contextMenu(getRoot(container));

        expect(startMidiLearn).toHaveBeenCalledWith({
            targetType: 'deviceParam',
            paramId: 'cutoff',
            trackId: 'track-1',
            deviceId: 'device-1',
        });
    });

    it('keeps knob editing and its title while refusing unsupported learning', () => {
        capability.hasMidiInput = false;
        capability.degradations = [
            { feature: 'midi-input', reason: 'api-absent', message: 'MIDI input is unavailable' },
        ];
        const onChange = vi.fn();
        const { container } = render(
            <MidiLearnRotaryKnob value={50} onChange={onChange} paramId="cutoff" title="Frequency" />
        );
        const root = getRoot(container);
        expect(root).toHaveAttribute('title', 'Frequency — MIDI input is unavailable');

        fireEvent.contextMenu(root);
        fireEvent.keyDown(root, { key: 'ArrowUp' });
        fireEvent.keyUp(root, { key: 'ArrowUp' });

        expect(startMidiLearn).not.toHaveBeenCalled();
        expect(onChange).toHaveBeenCalledWith(50.5, false);
    });

    it('does not add an unavailable reason or context-menu handler without a parameter id', () => {
        capability.hasMidiInput = false;
        capability.degradations = [
            { feature: 'midi-input', reason: 'api-absent', message: 'MIDI input is unavailable' },
        ];
        const { container } = render(<MidiLearnRotaryKnob value={50} onChange={vi.fn()} title="Frequency" />);
        const root = getRoot(container);
        expect(root).toHaveAttribute('title', 'Frequency');

        const event = fireEvent.contextMenu(root);

        expect(event).toBe(true);
        expect(startMidiLearn).not.toHaveBeenCalled();
    });

    it('does not substitute a "global" trackId sentinel when none is supplied (F-11)', () => {
        const { container } = render(<MidiLearnRotaryKnob value={50} onChange={vi.fn()} paramId="cutoff" />);

        fireEvent.contextMenu(getRoot(container));

        expect(startMidiLearn).toHaveBeenCalledWith({
            targetType: 'fermenterGlobalParam',
            paramId: 'cutoff',
            trackId: undefined,
            deviceId: undefined,
        });
    });

    it('cancels an in-progress learn on the context menu instead of re-arming it (F-10)', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: { targetType: 'fermenterGlobalParam', paramId: 'cutoff' },
        });

        const { container } = render(<MidiLearnRotaryKnob value={50} onChange={vi.fn()} paramId="cutoff" />);

        fireEvent.contextMenu(getRoot(container));

        expect(stopMidiLearn).toHaveBeenCalledTimes(1);
        expect(startMidiLearn).not.toHaveBeenCalled();
    });

    it('removes the existing mapping on Alt+right-click instead of starting a new learn (F-10)', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'mapping-1',
                    channel: 1,
                    cc: 74,
                    targetType: 'deviceParam',
                    trackId: 'track-1',
                    deviceId: 'device-1',
                    paramId: 'cutoff',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            isLearning: false,
            learningTarget: null,
        });

        const { container } = render(
            <MidiLearnRotaryKnob
                value={50}
                onChange={vi.fn()}
                paramId="cutoff"
                targetType="deviceParam"
                trackId="track-1"
                deviceId="device-1"
            />
        );

        fireEvent.contextMenu(getRoot(container), { altKey: true });

        expect(removeMapping).toHaveBeenCalledWith('mapping-1');
        expect(startMidiLearn).not.toHaveBeenCalled();
    });

    it('starts a new learn on plain right-click even when Alt is held but no mapping exists', () => {
        const { container } = render(
            <MidiLearnRotaryKnob
                value={50}
                onChange={vi.fn()}
                paramId="cutoff"
                targetType="deviceParam"
                trackId="track-1"
                deviceId="device-1"
            />
        );

        fireEvent.contextMenu(getRoot(container), { altKey: true });

        expect(removeMapping).not.toHaveBeenCalled();
        expect(startMidiLearn).toHaveBeenCalledTimes(1);
    });

    it('isolates fermenterGlobalParam learning, mapped indicator, startMidiLearn, and Alt+right-click by deviceId', () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'ferm1-mapping',
                    channel: 0,
                    cc: 21,
                    targetType: 'fermenterGlobalParam',
                    deviceId: 'ferm1',
                    paramId: 'oscLevel',
                    minValue: 0,
                    maxValue: 1,
                },
            ],
            isLearning: true,
            learningTarget: {
                targetType: 'fermenterGlobalParam',
                deviceId: 'ferm2',
                paramId: 'oscLevel',
            },
        });

        const firstKnob = render(
            <MidiLearnRotaryKnob
                value={0.5}
                onChange={vi.fn()}
                targetType="fermenterGlobalParam"
                deviceId="ferm1"
                paramId="oscLevel"
            />
        );
        const secondKnob = render(
            <MidiLearnRotaryKnob
                value={0.5}
                onChange={vi.fn()}
                targetType="fermenterGlobalParam"
                deviceId="ferm2"
                paramId="oscLevel"
            />
        );

        expect(firstKnob.container.querySelector('.size-2.rounded-full')).toBeInTheDocument();
        expect(firstKnob.container.querySelector('.border-dashed')).not.toBeInTheDocument();
        expect(secondKnob.container.querySelector('.size-2.rounded-full')).not.toBeInTheDocument();
        expect(secondKnob.container.querySelector('.border-dashed')).toBeInTheDocument();

        fireEvent.contextMenu(getRoot(firstKnob.container), { altKey: true });
        expect(removeMapping).toHaveBeenCalledExactlyOnceWith('ferm1-mapping');

        fireEvent.contextMenu(getRoot(secondKnob.container));
        expect(stopMidiLearn).toHaveBeenCalledTimes(1);

        act(() => {
            midiLearnStore.set(baseMidiState);
        });
        fireEvent.contextMenu(getRoot(secondKnob.container));
        expect(startMidiLearn).toHaveBeenCalledExactlyOnceWith({
            targetType: 'fermenterGlobalParam',
            trackId: undefined,
            deviceId: 'ferm2',
            paramId: 'oscLevel',
        });
    });
});
