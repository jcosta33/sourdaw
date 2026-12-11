/**
 * The registered-parameter state a chase restores (#7685): a Data Entry means
 * what the parameter selected when it arrived says, so the state is each
 * parameter's data behind its own select and then the selection the channel
 * ends on, never one value per controller.
 */

import { describe, expect, it } from 'vitest';

import { createMidiChannelControllerState } from '../../../models/MidiControllerState';
import { applyRegisteredParameterChange } from '../../../services/applyRegisteredParameterChange';
import { decodeRegisteredParameterState } from '../decodeRegisteredParameterState';
import { projectChasedRegisteredParameters } from '../projectChasedRegisteredParameters';

const cc = (controller: number, value: number, channel = 0) => ({ channel, controller, value });

/** What a receiver that keeps data per parameter holds after the messages: each parameter's data bytes and step count. */
function valuesByParameter(messages: readonly ReturnType<typeof cc>[]): Record<string, unknown> {
    const state = createMidiChannelControllerState();
    const values: Record<string, { msb?: number; lsb?: number; steps: number }> = {};
    for (const { controller, value } of messages) {
        applyRegisteredParameterChange(state, controller, value);
        const isData = controller === 6 || controller === 38 || controller === 96 || controller === 97;
        if (isData && state.selectedParameterKind !== null) {
            const key = `${state.selectedParameterKind}:${state.selectedParameterMsb}:${state.selectedParameterLsb}`;
            const held = (values[key] ??= { steps: 0 });
            if (controller === 6) {
                held.msb = value;
                held.lsb = 0;
                held.steps = 0;
            } else if (controller === 38) {
                held.lsb = value;
            } else {
                held.steps += controller === 96 ? 1 : -1;
            }
        }
    }
    return values;
}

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
            projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(6, 12), cc(100, 1), cc(6, 50), cc(38, 7)])
        ).toEqual([cc(101, 0), cc(100, 0), cc(6, 12), cc(101, 0), cc(100, 1), cc(6, 50), cc(38, 7)]);
    });

    it('restores the parameter selected and written again last after the one written in between, from the segment its last MSB opened', () => {
        const stream = [
            cc(101, 0),
            cc(100, 0),
            cc(6, 5),
            cc(100, 1),
            cc(6, 3),
            cc(100, 0),
            cc(6, 7),
            cc(101, 127),
            cc(100, 127),
        ];
        const chased = projectChasedRegisteredParameters(stream);

        expect(chased).toEqual([
            cc(101, 0),
            cc(100, 1),
            cc(6, 3),
            cc(101, 0),
            cc(100, 0),
            cc(6, 7),
            cc(101, 127),
            cc(100, 127),
        ]);
        expect(decodeRegisteredParameterState(chased)).toEqual(decodeRegisteredParameterState(stream));
    });

    it('ends only the final selection on a bare select, not a parameter selected bare before another', () => {
        const stream = [
            cc(101, 0),
            cc(100, 0),
            cc(6, 5),
            cc(99, 3),
            cc(98, 4),
            cc(6, 7),
            cc(101, 0),
            cc(100, 0),
            cc(99, 3),
            cc(98, 4),
            cc(38, 9),
        ];
        const chased = projectChasedRegisteredParameters(stream);

        expect(chased).toEqual([
            cc(101, 0),
            cc(100, 0),
            cc(6, 5),
            cc(99, 3),
            cc(98, 4),
            cc(6, 7),
            cc(99, 3),
            cc(98, 4),
            cc(38, 9),
        ]);
        expect(valuesByParameter(chased)).toEqual(valuesByParameter(stream));
        expect(decodeRegisteredParameterState(chased)).toEqual(decodeRegisteredParameterState(stream));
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

    it('sends the writes since the select as sent, so the machine itself lets a Data Entry MSB supersede the pending LSB', () => {
        const stream = [cc(101, 0), cc(100, 0), cc(6, 1), cc(38, 50), cc(6, 2)];

        expect(projectChasedRegisteredParameters(stream)).toEqual(stream);
        expect(decodeRegisteredParameterState(projectChasedRegisteredParameters(stream))).toEqual(
            decodeRegisteredParameterState(stream)
        );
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

    it('sends steps no Data Entry preceded as sent on the bend range behind an anchor at its power-on range, and drops them on any other parameter', () => {
        expect(projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(96, 0), cc(96, 0), cc(97, 0)])).toEqual([
            cc(101, 0),
            cc(100, 0),
            cc(6, 2),
            cc(38, 0),
            cc(101, 0),
            cc(100, 0),
            cc(96, 0),
            cc(96, 0),
            cc(97, 0),
        ]);
        expect(projectChasedRegisteredParameters([cc(99, 0), cc(98, 5), cc(96, 0), cc(96, 0)])).toEqual([
            cc(99, 0),
            cc(98, 5),
        ]);
    });

    it('invents no Data Entry MSB for a parameter whose steps a Data Entry LSB follows, and drops the steps', () => {
        expect(projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(96, 0), cc(38, 62)])).toEqual([
            cc(99, 5),
            cc(98, 2),
            cc(38, 62),
        ]);
    });

    it('keeps an earlier Data Entry LSB raw and drops the step behind it ahead of a later LSB with no MSB', () => {
        expect(projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(38, 10), cc(96, 0), cc(38, 62)])).toEqual([
            cc(99, 5),
            cc(98, 2),
            cc(38, 10),
            cc(38, 62),
        ]);
    });

    it('keeps the Data Entry LSB written before a reselect, drops the step after it, and ends on the bare select', () => {
        expect(
            projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(38, 10), cc(99, 5), cc(98, 2), cc(96, 0)])
        ).toEqual([cc(99, 5), cc(98, 2), cc(38, 10), cc(99, 5), cc(98, 2)]);
    });

    it('leaves a fresh channel on the range steps no Data Entry preceded reach, which a chase over the stream would step again', () => {
        const stream = [cc(101, 0), cc(100, 0), cc(96, 0), cc(96, 0)];

        expect(decodeRegisteredParameterState(projectChasedRegisteredParameters(stream)).bendRangeSemitones).toBe(
            decodeRegisteredParameterState(stream).bendRangeSemitones
        );
    });

    it.each([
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

    it('leaves an increment a fresh Data Entry follows to the machine, which that Data Entry resets', () => {
        const stream = [cc(101, 0), cc(100, 0), cc(6, 2), cc(96, 0), cc(6, 5)];
        const chased = projectChasedRegisteredParameters(stream);

        expect(chased).toEqual(stream);
        expect(decodeRegisteredParameterState(chased).bendRangeSemitones).toBe(5);
    });

    it('keeps an increment across a reselect of its parameter, which the machine keeps the value for', () => {
        expect(
            projectChasedRegisteredParameters([cc(101, 0), cc(100, 0), cc(6, 2), cc(96, 0), cc(101, 0), cc(100, 0)])
        ).toEqual([cc(101, 0), cc(100, 0), cc(6, 2), cc(96, 0), cc(101, 0), cc(100, 0)]);
    });

    describe('the final selection is selected again after the data it held before its last select', () => {
        it('re-sends the select, then the LSB written since, behind the data held before it', () => {
            expect(projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(6, 76), cc(99, 5), cc(38, 61)])).toEqual(
                [cc(99, 5), cc(98, 2), cc(6, 76), cc(99, 5), cc(98, 2), cc(38, 61)]
            );
        });

        it('sends only the segment an MSB written since opened, which supersedes the data held before it', () => {
            const stream = [cc(99, 5), cc(98, 2), cc(6, 76), cc(99, 5), cc(6, 41)];
            const chased = projectChasedRegisteredParameters(stream);

            expect(chased).toEqual([cc(99, 5), cc(98, 2), cc(6, 41)]);
            expect(valuesByParameter(chased)).toEqual(valuesByParameter(stream));
            expect(decodeRegisteredParameterState(chased)).toEqual(decodeRegisteredParameterState(stream));
        });

        it('ends on the select when nothing was written after the last select', () => {
            expect(projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(6, 76), cc(99, 5)])).toEqual([
                cc(99, 5),
                cc(98, 2),
                cc(6, 76),
                cc(99, 5),
                cc(98, 2),
            ]);
        });

        it('sends the select once when its data was all written after its only select', () => {
            expect(projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(6, 76)])).toEqual([
                cc(99, 5),
                cc(98, 2),
                cc(6, 76),
            ]);
        });

        it('sends nothing more when the final selection is null', () => {
            expect(
                projectChasedRegisteredParameters([cc(99, 5), cc(98, 2), cc(6, 76), cc(101, 127), cc(100, 127)])
            ).toEqual([cc(99, 5), cc(98, 2), cc(6, 76), cc(101, 127), cc(100, 127)]);
        });

        it.each([
            {
                name: 'a step written since',
                stream: [cc(101, 0), cc(100, 0), cc(6, 2), cc(101, 0), cc(96, 0)],
                chased: [cc(101, 0), cc(100, 0), cc(6, 2), cc(101, 0), cc(100, 0), cc(96, 0)],
            },
            {
                name: 'only an LSB written since',
                stream: [cc(101, 0), cc(100, 0), cc(6, 2), cc(101, 0), cc(38, 30)],
                chased: [cc(101, 0), cc(100, 0), cc(6, 2), cc(101, 0), cc(100, 0), cc(38, 30)],
            },
        ])('keeps the bend range with $name as continuous play leaves it', ({ stream, chased }) => {
            expect(projectChasedRegisteredParameters(stream)).toEqual(chased);
            expect(decodeRegisteredParameterState(chased)).toEqual(decodeRegisteredParameterState(stream));
            expect(valuesByParameter(chased)).toEqual(valuesByParameter(stream));
        });
    });

    it('stays well inside the engine bank for a realistic history, because it grows only from each parameter’s last MSB-led segment', () => {
        const rpn = (lsb: number) => [cc(101, 0), cc(100, lsb)];
        const nrpn = (msb: number, lsb: number) => [cc(99, msb), cc(98, lsb)];
        const written = (select: ReturnType<typeof cc>[], msb: number, lsb: number) => [
            ...select,
            cc(6, msb),
            cc(38, lsb),
        ];
        const stream = [
            ...written(rpn(0), 2, 10),
            ...written(rpn(1), 3, 11),
            ...written(nrpn(3, 4), 4, 12),
            ...written(nrpn(5, 6), 5, 13),
            ...written(nrpn(7, 8), 6, 14),
            ...written(nrpn(9, 1), 7, 15),
            ...written(nrpn(3, 4), 40, 50),
            ...written(nrpn(7, 8), 41, 51),
            ...written(rpn(0), 8, 20),
            ...rpn(0),
            cc(6, 9),
            cc(96, 0),
            cc(96, 0),
        ];
        const chased = projectChasedRegisteredParameters(stream);

        expect(stream).toHaveLength(41);
        expect(chased).toHaveLength(25);
        expect(decodeRegisteredParameterState(chased)).toEqual(decodeRegisteredParameterState(stream));
        expect(valuesByParameter(chased)).toEqual(valuesByParameter(stream));
    });

    it('ignores an increment while no parameter is selected or the null one is', () => {
        expect(projectChasedRegisteredParameters([cc(96, 0), cc(101, 127), cc(100, 127), cc(96, 0)])).toEqual([
            cc(101, 127),
            cc(100, 127),
        ]);
    });
});
