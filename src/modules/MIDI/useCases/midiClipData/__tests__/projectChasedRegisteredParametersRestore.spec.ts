/**
 * The restore a chase sends (#7685) holds the registered-parameter state the
 * history it replaces left, under both oracles: the decoder the live input and
 * stored playback share, and a receiver that keeps a value per parameter. Every
 * history of one to four registered-family messages is checked, with the select
 * values reaching RPN 0:0 and with them reaching one other parameter.
 */

import { describe, expect, it } from 'vitest';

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

function historiesUpTo(length: number): number[][] {
    let histories: number[][] = FAMILY.map((controller) => [controller]);
    const all = [...histories];
    for (let size = 2; size <= length; size += 1) {
        histories = histories.flatMap((history) => FAMILY.map((controller) => [...history, controller]));
        all.push(...histories);
    }
    return all;
}

/* ── A receiver that keeps a value per parameter ───────────────────────── */

type ParameterValue = { msb: number | undefined; lsb: number | undefined; steps: number; unknown: boolean };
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
        unknown: false,
    };
    if (controller === DATA_ENTRY_MSB) {
        receiver.values.set(key, { msb: value, lsb: 0, steps: 0, unknown: false });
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
    receiver.values.set(key, {
        ...current,
        steps: current.steps + step,
        unknown: current.unknown || current.msb === undefined,
    });
}

function receiverAfter(messages: readonly Message[]): Receiver {
    const receiver: Receiver = { kind: null, msb: 0, lsb: 0, values: new Map() };
    for (const message of messages) {
        receive(receiver, message);
    }
    return receiver;
}

/** What the restored receiver gets wrong against the history's: its selection, a byte never written, a known value lost or changed. */
function receiverProblems(history: Receiver, restored: Receiver): string[] {
    const problems: string[] = [];
    if (history.kind !== restored.kind || history.msb !== restored.msb || history.lsb !== restored.lsb) {
        problems.push(
            `selection held ${String(restored.kind)}:${restored.msb}:${restored.lsb} owed ${String(history.kind)}:${history.msb}:${history.lsb}`
        );
    }
    for (const [key, held] of restored.values) {
        const owed = history.values.get(key);
        for (const byte of ['msb', 'lsb'] as const) {
            if (held[byte] !== undefined && owed?.[byte] === undefined) {
                problems.push(`${key} ${byte} written ${held[byte]}, never by the history`);
            }
        }
    }
    for (const [key, owed] of history.values) {
        const held = restored.values.get(key);
        if (owed.unknown) {
            continue;
        }
        if (!held || held.unknown || held.msb !== owed.msb || held.lsb !== owed.lsb || held.steps !== owed.steps) {
            problems.push(`${key} held ${JSON.stringify(held)} owed ${JSON.stringify(owed)}`);
        }
    }
    return problems;
}

function restoredProblems(history: readonly Message[]): string[] {
    const restore = projectChasedRegisteredParameters(history);
    return receiverProblems(receiverAfter(history), receiverAfter(restore));
}

function decoderProblems(history: readonly Message[]): string[] {
    const restore = projectChasedRegisteredParameters(history);
    const owed = decodeRegisteredParameterState(history);
    const held = decodeRegisteredParameterState(restore);
    if (JSON.stringify(held) === JSON.stringify(owed)) {
        return [];
    }
    return [`decoder held ${JSON.stringify(held)} owed ${JSON.stringify(owed)}`];
}

function failuresOf(
    selects: SelectValues,
    problemsOf: (history: readonly Message[]) => string[]
): { count: number; first: string[] } {
    const failures: string[] = [];
    for (const controllers of historiesUpTo(4)) {
        const history = controllers.map((controller, index) => messageAt(controller, index, selects));
        const problems = problemsOf(history);
        if (problems.length > 0) {
            failures.push(`${controllers.join(' ')}: ${problems.join('; ')}`);
        }
    }
    return { count: failures.length, first: failures.slice(0, 3) };
}

const cc = (controller: number, value: number): Message => ({ channel: 0, controller, value });

describe('restore(history) holds the state the history left', () => {
    it('enumerates 4680 histories of one to four messages', () => {
        expect(historiesUpTo(4)).toHaveLength(4680);
    });

    describe.each([
        ['selects reaching RPN 0:0', SELECTS_REACHING_THE_BEND_RANGE],
        ['selects reaching one other parameter', SELECTS_REACHING_ONE_OTHER_PARAMETER],
    ])('%s', (_name, selects) => {
        it('decodes to the selection, data bytes and bend range the history decodes to', () => {
            expect(failuresOf(selects, decoderProblems)).toEqual({ count: 0, first: [] });
        });

        it('writes no byte the history never wrote and holds every parameter value the history knew', () => {
            expect(failuresOf(selects, restoredProblems)).toEqual({ count: 0, first: [] });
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
