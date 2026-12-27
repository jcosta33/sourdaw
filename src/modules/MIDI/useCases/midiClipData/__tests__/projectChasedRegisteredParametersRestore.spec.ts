/**
 * The restore a chase sends (#7685) holds the registered-parameter state the
 * history it replaces left, under both oracles: the decoder the live input and
 * stored playback share, and a receiver that keeps a value per parameter. Every
 * history of one to four registered-family messages is checked, with the select
 * values reaching RPN 0:0 and with them reaching one other parameter, and so is
 * every history of five and six steps over full selects of two parameters and
 * the four data controllers, which reaches the repeated selects the shorter
 * histories cannot.
 *
 * The restore also lands the same from any state the instrument held before it:
 * what the history determines is compared after a fresh channel, after the
 * history itself, after a writer of every parameter that leaves the bend range
 * at its clamp, and after every history of three messages, and a restore sent
 * twice after the history leaves the same state.
 */

import { describe, expect, it } from 'vitest';

import { createMidiChannelControllerState, type MidiChannelControllerState } from '../../../models/MidiControllerState';
import { applyRegisteredParameterChange } from '../../../services/applyRegisteredParameterChange';
import { decodeRegisteredParameterState } from '../decodeRegisteredParameterState';
import { projectChasedRegisteredParameters } from '../projectChasedRegisteredParameters';

const NRPN_MSB = 99;
const NRPN_LSB = 98;
const RPN_MSB = 101;
const RPN_LSB = 100;
const DATA_ENTRY_MSB = 6;
const DATA_ENTRY_LSB = 38;
const DATA_INCREMENT = 96;
const DATA_DECREMENT = 97;
const NULL_SELECT = 127;
const DEFAULT_BEND_RANGE_SEMITONES = 2;
const FAMILY = [
    NRPN_MSB,
    NRPN_LSB,
    RPN_MSB,
    RPN_LSB,
    DATA_ENTRY_MSB,
    DATA_ENTRY_LSB,
    DATA_INCREMENT,
    DATA_DECREMENT,
] as const;

type Message = Readonly<{ channel: number; controller: number; value: number }>;
type SelectValues = Readonly<Record<number, number>>;

const cc = (controller: number, value: number): Message => ({ channel: 0, controller, value });

/** Selects that reach RPN 0:0, and the NRPN 0:0 beside it. */
const SELECTS_REACHING_THE_BEND_RANGE: SelectValues = {
    [NRPN_MSB]: 0,
    [NRPN_LSB]: 0,
    [RPN_MSB]: 0,
    [RPN_LSB]: 0,
};
/** Selects that reach one other parameter per bank, whose halves differ from each other and from 127. */
const SELECTS_REACHING_ONE_OTHER_PARAMETER: SelectValues = {
    [NRPN_MSB]: 5,
    [NRPN_LSB]: 9,
    [RPN_MSB]: 5,
    [RPN_LSB]: 9,
};

function messageAt(controller: number, index: number, selects: SelectValues): Message {
    if (controller === DATA_ENTRY_MSB) {
        return { channel: 0, controller, value: 10 + index };
    }
    if (controller === DATA_ENTRY_LSB) {
        return { channel: 0, controller, value: 40 + index };
    }
    return { channel: 0, controller, value: selects[controller] ?? 0 };
}

function sequencesOf(alphabet: readonly number[], length: number): number[][] {
    let sequences: number[][] = [[]];
    for (let size = 0; size < length; size += 1) {
        sequences = sequences.flatMap((sequence) => alphabet.map((symbol) => [...sequence, symbol]));
    }
    return sequences;
}

function historiesUpTo(length: number): number[][] {
    return Array.from({ length }, (_, index) => sequencesOf(FAMILY, index + 1)).flat();
}

/** One step of a reduced history: a full select of RPN 0:0 or of one NRPN, or a data controller. */
const SELECT_RPN_0 = -1;
const SELECT_NRPN = -2;
const REDUCED_ALPHABET = [
    SELECT_RPN_0,
    SELECT_NRPN,
    DATA_ENTRY_MSB,
    DATA_ENTRY_LSB,
    DATA_INCREMENT,
    DATA_DECREMENT,
] as const;
const REDUCED_LENGTHS = [5, 6] as const;

function messagesOfSteps(steps: readonly number[]): Message[] {
    return steps.flatMap((step, index) => {
        if (step === SELECT_RPN_0) {
            return [cc(RPN_MSB, 0), cc(RPN_LSB, 0)];
        }
        if (step === SELECT_NRPN) {
            return [cc(NRPN_MSB, 3), cc(NRPN_LSB, 4)];
        }
        return [messageAt(step, index, {})];
    });
}

function reducedHistories(): Message[][] {
    return REDUCED_LENGTHS.flatMap((length) => sequencesOf(REDUCED_ALPHABET, length)).map(messagesOfSteps);
}

/* ── The states a restore may land on ──────────────────────────────────── */

const WRITER_DATA_ENTRY_MSB = 100;
const WRITER_DATA_ENTRY_LSB = 77;
const MAX_BEND_RANGE = 127;
const WRITER_SELECT_HALVES = { msb: [0, 5, 3], lsb: [0, 9, 4] } as const;

function selectOf(kind: 'rpn' | 'nrpn', msb: number, lsb: number): Message[] {
    return kind === 'rpn' ? [cc(RPN_MSB, msb), cc(RPN_LSB, lsb)] : [cc(NRPN_MSB, msb), cc(NRPN_LSB, lsb)];
}

/**
 * Selects and writes every parameter the enumerations reach, values none of
 * them writes, then leaves the bend range at its clamp and a selection no
 * history ends on.
 */
const ALL_PARAMETER_WRITER: readonly Message[] = [
    ...(['rpn', 'nrpn'] as const).flatMap((kind) =>
        WRITER_SELECT_HALVES.msb.flatMap((msb) =>
            WRITER_SELECT_HALVES.lsb.flatMap((lsb) => [
                ...selectOf(kind, msb, lsb),
                cc(DATA_ENTRY_MSB, WRITER_DATA_ENTRY_MSB),
                cc(DATA_ENTRY_LSB, WRITER_DATA_ENTRY_LSB),
                cc(DATA_INCREMENT, 0),
                cc(DATA_INCREMENT, 0),
                cc(DATA_DECREMENT, 0),
            ])
        )
    ),
    ...selectOf('rpn', 0, 0),
    cc(DATA_ENTRY_MSB, MAX_BEND_RANGE),
    cc(DATA_INCREMENT, 0),
    ...selectOf('nrpn', 9, 9),
];

/**
 * One sequence a scenario plays after a history. A scenario that starts from a
 * known prior state names the messages it continues from, so the decoder can
 * continue that state instead of folding the prior state's messages again.
 */
type PlayedSequence = Readonly<{ messages: readonly Message[]; prior?: readonly Message[] }>;

/** What a scenario plays after a history: each sequence is one prior state followed by the restore. */
type Scenario = (history: readonly Message[], restore: readonly Message[]) => Iterable<PlayedSequence>;

const afterFreshChannel: Scenario = (_history, restore) => [{ messages: restore }];

const SCENARIOS: readonly (readonly [string, Scenario])[] = [
    ['a fresh channel', afterFreshChannel],
    ['the history itself', (history, restore) => [{ messages: [...history, ...restore], prior: history }]],
    [
        'a writer of every parameter that leaves the bend range at its clamp',
        (_history, restore) => [{ messages: [...ALL_PARAMETER_WRITER, ...restore], prior: ALL_PARAMETER_WRITER }],
    ],
    [
        'the restore sent twice after the history',
        (history, restore) => [{ messages: [...history, ...restore, ...restore], prior: history }],
    ],
];

const PRIOR_HISTORY_LENGTH = 3;
/** Every history of three messages over the reduced alphabet, each a prior state the restore must land from. */
const PRIOR_HISTORIES = sequencesOf(REDUCED_ALPHABET, PRIOR_HISTORY_LENGTH).map(messagesOfSteps);
const afterEveryShortHistory: Scenario = function* (_history, restore) {
    for (const prior of PRIOR_HISTORIES) {
        yield { messages: [...prior, ...restore], prior };
    }
};

/* ── A receiver that keeps a value per parameter ───────────────────────── */

type ParameterValue = { msb: number | undefined; lsb: number | undefined; steps: number };
type Receiver = {
    kind: 'rpn' | 'nrpn' | null;
    msb: number;
    lsb: number;
    values: Map<string, ParameterValue>;
};

function selectHalf(receiver: Receiver, kind: 'rpn' | 'nrpn', isMsb: boolean, value: number): void {
    if (receiver.kind !== kind) {
        receiver.msb = 0;
        receiver.lsb = 0;
    }
    receiver.kind = kind;
    if (isMsb) {
        receiver.msb = value;
    } else {
        receiver.lsb = value;
    }
}

function selectedKey(receiver: Receiver): string | null {
    if (receiver.kind === null || (receiver.msb === NULL_SELECT && receiver.lsb === NULL_SELECT)) {
        return null;
    }
    return `${receiver.kind}:${receiver.msb}:${receiver.lsb}`;
}

function receive(receiver: Receiver, { controller, value }: Message): void {
    if (controller === RPN_MSB || controller === RPN_LSB) {
        selectHalf(receiver, 'rpn', controller === RPN_MSB, value);
        return;
    }
    if (controller === NRPN_MSB || controller === NRPN_LSB) {
        selectHalf(receiver, 'nrpn', controller === NRPN_MSB, value);
        return;
    }
    const key = selectedKey(receiver);
    if (key === null) {
        return;
    }
    const isBendRange = key === 'rpn:0:0';
    const current = receiver.values.get(key) ?? {
        msb: isBendRange ? DEFAULT_BEND_RANGE_SEMITONES : undefined,
        lsb: isBendRange ? 0 : undefined,
        steps: 0,
    };
    if (controller === DATA_ENTRY_MSB) {
        receiver.values.set(key, { msb: value, lsb: 0, steps: 0 });
        return;
    }
    if (controller === DATA_ENTRY_LSB) {
        receiver.values.set(key, { ...current, lsb: value });
        return;
    }
    const step = controller === DATA_INCREMENT ? 1 : -1;
    if (isBendRange) {
        receiver.values.set(key, { ...current, msb: Math.min(127, Math.max(0, (current.msb ?? 0) + step)) });
        return;
    }
    if (current.msb === undefined) {
        return;
    }
    receiver.values.set(key, { ...current, steps: current.steps + step });
}

/**
 * The oracles read the state the same history leaves against every prior state
 * scenario, so the receiver it leaves is read once per sequence.
 */
const receiversByHistory = new WeakMap<readonly Message[], Receiver>();

function receiverAfter(messages: readonly Message[]): Receiver {
    const cached = receiversByHistory.get(messages);
    if (cached !== undefined) {
        return cached;
    }
    const receiver: Receiver = { kind: null, msb: 0, lsb: 0, values: new Map() };
    for (const message of messages) {
        receive(receiver, message);
    }
    receiversByHistory.set(messages, receiver);
    return receiver;
}

/** The decoder's shared state machine, continued from a state that already took the messages before `fromIndex`. */
function applyMessages(
    state: MidiChannelControllerState,
    messages: readonly Message[],
    fromIndex: number
): MidiChannelControllerState {
    for (let index = fromIndex; index < messages.length; index += 1) {
        const message = messages[index];
        if (message === undefined) {
            continue;
        }
        applyRegisteredParameterChange(state, message.controller, message.value);
    }
    return state;
}

/**
 * The decoder state a sequence leaves, folded once per sequence: every prior
 * state a scenario reuses reads the state it already left instead of folding
 * its messages again.
 */
const decodersBySequence = new WeakMap<readonly Message[], MidiChannelControllerState>();

function decoderStateAfter(messages: readonly Message[]): MidiChannelControllerState {
    const cached = decodersBySequence.get(messages);
    if (cached !== undefined) {
        return cached;
    }
    const state = applyMessages(createMidiChannelControllerState(), messages, 0);
    decodersBySequence.set(messages, state);
    return state;
}

/**
 * A fresh decoder state for a continuation: the machine mutates its scalar
 * fields in place, so a sequence must not share them with the cached state.
 * `highResolution` is shared because applyRegisteredParameterChange never
 * mutates that map.
 */
function continueDecoderState(state: MidiChannelControllerState): MidiChannelControllerState {
    return {
        highResolution: state.highResolution,
        selectedParameterKind: state.selectedParameterKind,
        selectedParameterMsb: state.selectedParameterMsb,
        selectedParameterLsb: state.selectedParameterLsb,
        dataEntryMsb: state.dataEntryMsb,
        dataEntryLsb: state.dataEntryLsb,
        bendRangeSemitones: state.bendRangeSemitones,
    };
}

/** Decoding a played sequence continues from the state its prior state leaves, as folding the whole sequence would. */
function decoderStateAfterPrior(prior: readonly Message[], played: readonly Message[]): MidiChannelControllerState {
    return applyMessages(continueDecoderState(decoderStateAfter(prior)), played, prior.length);
}

/**
 * What the history determines, and so what a restore owes from any prior state:
 * its selection; per parameter it wrote data to, the fine half, and the coarse
 * half with the steps applied after it. A parameter whose coarse half the
 * history never wrote (no Data Entry MSB) has none to owe, and steps before its
 * first MSB are lost to it, so both are skipped there; RPN 0:0 is never
 * unknown, its default is 2/0.
 */
function receiverProblems(owed: Receiver, held: Receiver): string[] {
    if (owed.kind === null) {
        return [];
    }
    const problems: string[] = [];
    if (owed.kind !== held.kind || owed.msb !== held.msb || owed.lsb !== held.lsb) {
        problems.push(
            `selection held ${String(held.kind)}:${held.msb}:${held.lsb} owed ${String(owed.kind)}:${owed.msb}:${owed.lsb}`
        );
    }
    for (const [key, owedValue] of owed.values) {
        const heldValue = held.values.get(key);
        const coarseDiffers =
            owedValue.msb !== undefined &&
            (heldValue === undefined || heldValue.msb !== owedValue.msb || heldValue.steps !== owedValue.steps);
        const fineDiffers = owedValue.lsb !== undefined && heldValue?.lsb !== owedValue.lsb;
        if (coarseDiffers || fineDiffers) {
            problems.push(`${key} held ${JSON.stringify(heldValue)} owed ${JSON.stringify(owedValue)}`);
        }
    }
    return problems;
}

/** From a fresh channel only: a byte the history never wrote must not appear either. */
function inventedBytes(owed: Receiver, held: Receiver): string[] {
    const problems: string[] = [];
    for (const [key, heldValue] of held.values) {
        for (const byte of ['msb', 'lsb'] as const) {
            if (heldValue[byte] !== undefined && owed.values.get(key)?.[byte] === undefined) {
                problems.push(`${key} ${byte} written ${heldValue[byte]}, never by the history`);
            }
        }
    }
    return problems;
}

/** What `played`, a prior state then the restore, leaves a per-parameter receiver wrong against the history. */
function receiverOracle(history: readonly Message[], played: readonly Message[]): string[] {
    return receiverProblems(receiverAfter(history), receiverAfter(played));
}

function freshReceiverOracle(history: readonly Message[], played: readonly Message[]): string[] {
    return [...receiverOracle(history, played), ...inventedBytes(receiverAfter(history), receiverAfter(played))];
}

/**
 * The decoder compares the selection and its data bytes once the history
 * selected anything, and the bend range only when the history wrote RPN 0:0
 * data, because no restore owes a range it never wrote.
 */
function decoderOracle(history: readonly Message[], played: readonly Message[], prior?: readonly Message[]): string[] {
    const owed = decoderStateAfter(history);
    if (owed.selectedParameterKind === null) {
        return [];
    }
    const held = prior === undefined ? decoderStateAfter(played) : decoderStateAfterPrior(prior, played);
    const wroteBendRange = receiverAfter(history).values.has('rpn:0:0');
    const selectionDiffers =
        held.selectedParameterKind !== owed.selectedParameterKind ||
        held.selectedParameterMsb !== owed.selectedParameterMsb ||
        held.selectedParameterLsb !== owed.selectedParameterLsb ||
        held.dataEntryMsb !== owed.dataEntryMsb ||
        held.dataEntryLsb !== owed.dataEntryLsb;
    const rangeDiffers = wroteBendRange && held.bendRangeSemitones !== owed.bendRangeSemitones;
    if (!selectionDiffers && !rangeDiffers) {
        return [];
    }
    return [`decoder held ${JSON.stringify(decoderSummary(held))} owed ${JSON.stringify(decoderSummary(owed))}`];
}

/** The fields of the decoder state the oracle compares, in the shape `decodeRegisteredParameterState` returns. */
function decoderSummary(state: MidiChannelControllerState) {
    return {
        kind: state.selectedParameterKind,
        selectedMsb: state.selectedParameterMsb,
        selectedLsb: state.selectedParameterLsb,
        dataEntryMsb: state.dataEntryMsb,
        dataEntryLsb: state.dataEntryLsb,
        bendRangeSemitones: state.bendRangeSemitones,
    };
}

type Oracle = (history: readonly Message[], played: readonly Message[], prior?: readonly Message[]) => string[];

function failuresOf(
    histories: readonly (readonly Message[])[],
    oracle: Oracle,
    scenario: Scenario = afterFreshChannel,
    stride = 1
): { count: number; first: string[] } {
    const failures: string[] = [];
    for (const [index, history] of histories.entries()) {
        if (index % stride !== 0) {
            continue;
        }
        const restore = projectChasedRegisteredParameters(history);
        let firstProblem: string | undefined;
        for (const { messages: played, prior } of scenario(history, restore)) {
            [firstProblem] = oracle(history, played, prior);
            if (firstProblem !== undefined) {
                break;
            }
        }
        if (firstProblem !== undefined) {
            failures.push(`${history.map(({ controller }) => controller).join(' ')}: ${firstProblem}`);
        }
    }
    return { count: failures.length, first: failures.slice(0, 3) };
}

function restoredProblems(history: readonly Message[]): string[] {
    return freshReceiverOracle(history, projectChasedRegisteredParameters(history));
}

function decoderProblems(history: readonly Message[]): string[] {
    return decoderOracle(history, projectChasedRegisteredParameters(history));
}

function fullAlphabetHistories(selects: SelectValues): Message[][] {
    return historiesUpTo(4).map((controllers) =>
        controllers.map((controller, index) => messageAt(controller, index, selects))
    );
}

describe('restore(history) holds the state the history left', () => {
    it('enumerates 4680 histories of one to four messages', () => {
        expect(historiesUpTo(4)).toHaveLength(4680);
    });

    it('enumerates 54432 histories of five and six steps over the reduced alphabet', () => {
        expect(reducedHistories()).toHaveLength(54432);
    });

    /** Every Nth history is run against every three-message prior; all 54432 reduced histories against all 216 would take about a minute. */
    describe.each([
        ['selects reaching RPN 0:0', fullAlphabetHistories(SELECTS_REACHING_THE_BEND_RANGE), 1],
        ['selects reaching one other parameter', fullAlphabetHistories(SELECTS_REACHING_ONE_OTHER_PARAMETER), 1],
        ['five and six steps over full selects of RPN 0:0 and an NRPN', reducedHistories(), 13],
    ])('%s', (_name, histories, priorStride) => {
        it('decodes to the selection, data bytes and bend range the history decodes to', () => {
            expect(failuresOf(histories, decoderOracle)).toEqual({ count: 0, first: [] });
        });

        it('writes no byte the history never wrote and holds every parameter value the history knew', () => {
            expect(failuresOf(histories, freshReceiverOracle)).toEqual({ count: 0, first: [] });
        });

        describe.each(SCENARIOS)('played after %s', (_prior, scenario) => {
            it('leaves the selection, data bytes and bend range the history determines', () => {
                expect(failuresOf(histories, decoderOracle, scenario)).toEqual({ count: 0, first: [] });
            });

            it('leaves every parameter value the history determines', () => {
                expect(failuresOf(histories, receiverOracle, scenario)).toEqual({ count: 0, first: [] });
            });
        });

        describe('played after every history of three messages', () => {
            it('leaves the selection, data bytes and bend range the history determines', () => {
                expect(failuresOf(histories, decoderOracle, afterEveryShortHistory, priorStride)).toEqual({
                    count: 0,
                    first: [],
                });
            });

            it('leaves every parameter value the history determines', () => {
                expect(failuresOf(histories, receiverOracle, afterEveryShortHistory, priorStride)).toEqual({
                    count: 0,
                    first: [],
                });
            });
        });
    });

    describe('a bend range no Data Entry MSB wrote', () => {
        const selectBendRange = [cc(RPN_MSB, 0), cc(RPN_LSB, 0)];
        const anchor = [...selectBendRange, cc(DATA_ENTRY_MSB, 2), cc(DATA_ENTRY_LSB, 0)];

        it('restores two increments behind an anchor at the power-on range, so the range is 4, not 6', () => {
            const history = [...selectBendRange, cc(DATA_INCREMENT, 0), cc(DATA_INCREMENT, 0)];
            const restore = projectChasedRegisteredParameters(history);

            expect(restore).toEqual([...anchor, ...selectBendRange, cc(DATA_INCREMENT, 0), cc(DATA_INCREMENT, 0)]);
            expect(decodeRegisteredParameterState(history).bendRangeSemitones).toBe(4);
            expect(decodeRegisteredParameterState(restore).bendRangeSemitones).toBe(4);
            expect(decodeRegisteredParameterState([...history, ...restore]).bendRangeSemitones).toBe(4);
            expect(decodeRegisteredParameterState([...history, ...restore, ...restore]).bendRangeSemitones).toBe(4);
            expect(decoderOracle(history, [...history, ...restore])).toEqual([]);
            expect(receiverOracle(history, [...history, ...restore])).toEqual([]);
        });

        it('keeps the anchor a segment of its own, so a Data Entry LSB after the select gives 0.43, not 2.43', () => {
            const history = [...selectBendRange, cc(DATA_ENTRY_LSB, 43)];
            const restore = projectChasedRegisteredParameters(history);

            expect(restore).toEqual([...anchor, ...selectBendRange, cc(DATA_ENTRY_LSB, 43)]);
            expect(decodeRegisteredParameterState(history).bendRangeSemitones).toBeCloseTo(0.43);
            expect(decodeRegisteredParameterState(restore).bendRangeSemitones).toBeCloseTo(0.43);
            expect(
                decodeRegisteredParameterState([...ALL_PARAMETER_WRITER, ...restore]).bendRangeSemitones
            ).toBeCloseTo(0.43);
            expect(decoderOracle(history, [...ALL_PARAMETER_WRITER, ...restore])).toEqual([]);
            expect(receiverOracle(history, [...ALL_PARAMETER_WRITER, ...restore])).toEqual([]);
        });
    });

    describe('another parameter whose steps no Data Entry MSB preceded', () => {
        const selectNrpn = [cc(NRPN_MSB, 3), cc(NRPN_LSB, 4)];

        it('drops the step before its first Data Entry MSB and keeps the LSB, the MSB and what follows raw', () => {
            const history = [
                ...selectNrpn,
                cc(DATA_INCREMENT, 0),
                cc(DATA_ENTRY_LSB, 5),
                cc(DATA_ENTRY_MSB, 3),
                cc(DATA_INCREMENT, 0),
            ];
            const restore = projectChasedRegisteredParameters(history);

            expect(restore).toEqual([
                ...selectNrpn,
                cc(DATA_ENTRY_LSB, 5),
                cc(DATA_ENTRY_MSB, 3),
                cc(DATA_INCREMENT, 0),
            ]);
            expect(decoderOracle(history, [...ALL_PARAMETER_WRITER, ...restore])).toEqual([]);
            expect(receiverOracle(history, [...ALL_PARAMETER_WRITER, ...restore])).toEqual([]);
        });

        it('ends on its bare select when the steps were all it held, so the data bytes are zero as they were', () => {
            const selectBendRange = [cc(RPN_MSB, 0), cc(RPN_LSB, 0)];
            const history = [
                ...selectBendRange,
                cc(DATA_ENTRY_MSB, 5),
                ...selectNrpn,
                cc(DATA_INCREMENT, 0),
                cc(DATA_DECREMENT, 0),
            ];
            const restore = projectChasedRegisteredParameters(history);

            expect(restore).toEqual([...selectBendRange, cc(DATA_ENTRY_MSB, 5), ...selectNrpn]);
            expect(decoderOracle(history, [...ALL_PARAMETER_WRITER, ...restore])).toEqual([]);
            expect(receiverOracle(history, [...ALL_PARAMETER_WRITER, ...restore])).toEqual([]);
        });
    });

    describe('a parameter whose data bytes were written across selects that each zeroed them', () => {
        const selectBendRange = [cc(RPN_MSB, 0), cc(RPN_LSB, 0)];
        const history = [
            ...selectBendRange,
            cc(DATA_ENTRY_MSB, 11),
            ...selectBendRange,
            cc(DATA_ENTRY_LSB, 43),
            ...selectBendRange,
        ];

        it('ends on the range the LSB left after the select zeroed the MSB, not on the MSB joined to it', () => {
            expect(decodeRegisteredParameterState(history).bendRangeSemitones).toBeCloseTo(0.43);
            expect(decoderProblems(history)).toEqual([]);
            expect(restoredProblems(history)).toEqual([]);
        });

        it('owes the same range after a Data Increment', () => {
            const stepped = [...history, cc(DATA_INCREMENT, 0)];
            expect(decodeRegisteredParameterState(stepped).bendRangeSemitones).toBeCloseTo(1.43);
            expect(decoderProblems(stepped)).toEqual([]);
            expect(restoredProblems(stepped)).toEqual([]);
        });
    });

    describe('a parameter selected again after its data, then another parameter selected', () => {
        const history = [
            cc(RPN_MSB, 0),
            cc(RPN_LSB, 0),
            cc(DATA_ENTRY_MSB, 5),
            cc(RPN_MSB, 0),
            cc(RPN_LSB, 0),
            cc(DATA_ENTRY_LSB, 60),
            cc(NRPN_MSB, 3),
            cc(NRPN_LSB, 4),
        ];

        it('keeps the range the LSB written after the second select leaves', () => {
            expect(decodeRegisteredParameterState(history).bendRangeSemitones).toBeCloseTo(0.6);
            expect(decoderProblems(history)).toEqual([]);
            expect(restoredProblems(history)).toEqual([]);
        });

        it('sends the data it held before that select, the select again, then the LSB alone', () => {
            expect(projectChasedRegisteredParameters(history).slice(0, 7)).toEqual([
                cc(RPN_MSB, 0),
                cc(RPN_LSB, 0),
                cc(DATA_ENTRY_MSB, 5),
                cc(RPN_MSB, 0),
                cc(RPN_LSB, 0),
                cc(DATA_ENTRY_LSB, 60),
                cc(NRPN_MSB, 3),
            ]);
        });
    });
});
