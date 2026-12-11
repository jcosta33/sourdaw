/**
 * The registered-parameter state a chase restores (#7685): a Data Entry means
 * what the parameter selected when it arrived says, so the state is each
 * parameter's data behind its own select and then the selection the channel
 * ends on, never one value per controller.
 */

import { describe, expect, it } from 'vitest';

import { createMidiChannelControllerState } from '../../../models/MidiControllerState';
import { applyRegisteredParameterChange } from '../../../services/applyRegisteredParameterChange';
import { projectChasedRegisteredParameters } from '../projectChasedRegisteredParameters';

const cc = (controller: number, value: number, channel = 0) => ({ channel, controller, value });

describe('projectChasedRegisteredParameters', () => {
    it('restores nothing from no messages', () => {
        expect(projectChasedRegisteredParameters([])).toEqual([]);
    });

    it('restores a parameter’s data behind its select and ends on the null selection', () => {
        expect(
            projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(6, 12), cc(101, 127), cc(100, 127)])
        ).toEqual([cc(101, 0), cc(100, 0), cc(6, 12), cc(101, 127), cc(100, 127)]);
    });

    it('restores each of two parameters’ data behind its own select, the one written last last', () => {
        expect(
            projectChasedRegisteredParameters([
                cc(101, 0),
                cc(100, 0),
                cc(6, 12),
                cc(101, 0),
                cc(100, 1),
                cc(6, 50),
                cc(38, 7),
            ])
        ).toEqual([cc(101, 0), cc(100, 0), cc(6, 12), cc(101, 0), cc(100, 1), cc(6, 50), cc(38, 7)]);
    });

    it('keeps an NRPN apart from the RPN with the same number', () => {
        expect(
            projectChasedRegisteredParameters([cc(101, 0), cc(100, 2), cc(6, 9), cc(99, 0), cc(98, 2), cc(6, 70)])
        ).toEqual([cc(101, 0), cc(100, 2), cc(6, 9), cc(99, 0), cc(98, 2), cc(6, 70)]);
    });

    it('leaves a Data Entry no parameter was selected for out of the chase', () => {
        expect(projectChasedRegisteredParameters([cc(6, 3), cc(101, 127), cc(100, 127), cc(6, 4)])).toEqual([
            cc(101, 127),
            cc(100, 127),
        ]);
    });

    it('restores each channel on its own', () => {
        expect(
            projectChasedRegisteredParameters([
                cc(101, 0, 0),
                cc(100, 0, 0),
                cc(6, 12, 0),
                cc(101, 0, 1),
                cc(100, 0, 1),
                cc(6, 24, 1),
            ])
        ).toEqual([cc(101, 0, 0), cc(100, 0, 0), cc(6, 12, 0), cc(101, 0, 1), cc(100, 0, 1), cc(6, 24, 1)]);
    });

    it('lets a Data Entry MSB supersede the pending LSB, as the machine does', () => {
        expect(projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(6, 1), cc(38, 50), cc(6, 2)])).toEqual([
            cc(101, 0),
            cc(100, 0),
            cc(6, 2),
        ]);
    });

    it('restores an increment on the bend range behind the data it stepped from', () => {
        expect(projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(6, 2), cc(96, 0), cc(96, 0)])).toEqual([
            cc(101, 0),
            cc(100, 0),
            cc(6, 2),
            cc(96, 0),
            cc(96, 0),
        ]);
    });

    it('restores steps on a range no Data Entry set as the absolute range, not as relative steps', () => {
        expect(projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(96, 0), cc(96, 0), cc(97, 0)])).toEqual([
            cc(101, 0),
            cc(100, 0),
            cc(6, 3),
            cc(38, 0),
        ]);
    });

    it('drops steps on any other parameter that no Data Entry set', () => {
        expect(projectChasedRegisteredParameters([cc(99, 0), cc(98, 5), cc(96, 0), cc(96, 0)])).toEqual([
            cc(99, 0),
            cc(98, 5),
        ]);
        expect(projectChasedRegisteredParameters([cc(101, 0), cc(100, 2), cc(97, 0)])).toEqual([
            cc(101, 0),
            cc(100, 2),
        ]);
    });

    it('invents no Data Entry MSB for a parameter whose steps a Data Entry LSB follows', () => {
        expect(projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(96, 0), cc(38, 62)])).toEqual([
            cc(99, 5),
            cc(98, 2),
            cc(38, 62),
        ]);
    });

    it('keeps an earlier Data Entry LSB and the step behind it raw ahead of a later LSB with no MSB', () => {
        expect(projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(38, 10), cc(96, 0), cc(38, 62)])).toEqual([
            cc(99, 5),
            cc(98, 2),
            cc(38, 10),
            cc(96, 0),
            cc(38, 62),
        ]);
    });

    it.each([
        { name: 'steps with no Data Entry', stream: [cc(101, 0), cc(100, 0), cc(96, 0), cc(96, 0)] },
        { name: 'steps behind a Data Entry', stream: [cc(101, 0), cc(100, 0), cc(6, 2), cc(38, 50), cc(96, 0)] },
        { name: 'steps then a Data Entry LSB', stream: [cc(101, 0), cc(100, 0), cc(96, 0), cc(38, 30), cc(97, 0)] },
    ])(
        'is idempotent for $name: a chase played on top of the stream, once or twice, leaves the same range',
        ({ stream }) => {
            const rangeAfter = (messages: readonly ReturnType<typeof cc>[]): number | undefined => {
                const state = createMidiChannelControllerState();
                for (const { controller, value } of messages) {
                    applyRegisteredParameterChange(state, controller, value);
                }
                return state.bendRangeSemitones;
            };
            const chased = projectChasedRegisteredParameters(stream);

            expect(rangeAfter([...stream, ...chased])).toBe(rangeAfter(stream));
            expect(rangeAfter([...stream, ...chased, ...chased])).toBe(rangeAfter(stream));
        }
    );

    it('keeps an NRPN step between its Data Entry MSB and LSB raw, in the order it was sent', () => {
        expect(projectChasedRegisteredParameters([cc(99, 1), cc(98, 2), cc(6, 5), cc(96, 0), cc(38, 3)])).toEqual([
            cc(99, 1),
            cc(98, 2),
            cc(6, 5),
            cc(96, 0),
            cc(38, 3),
        ]);
    });

    it('drops an increment a fresh Data Entry follows', () => {
        expect(projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(6, 2), cc(96, 0), cc(6, 5)])).toEqual([
            cc(101, 0),
            cc(100, 0),
            cc(6, 5),
        ]);
    });

    it('keeps an increment across a reselect of its parameter, which the machine keeps the value for', () => {
        expect(
            projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(6, 2), cc(96, 0), cc(101, 0), cc(100, 0)])
        ).toEqual([cc(101, 0), cc(100, 0), cc(6, 2), cc(96, 0)]);
    });

    it('ignores an increment while no parameter is selected or the null one is', () => {
        expect(projectChasedRegisteredParameters([cc(96, 0), cc(101, 127), cc(100, 127), cc(96, 0)])).toEqual([
            cc(101, 127),
            cc(100, 127),
        ]);
    });
});
