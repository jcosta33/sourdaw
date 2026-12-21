type PcmTap = { pcm: Float32Array; stamps: Int32Array };
type StereoChannel = 0 | 1;
type TapName = 'primary' | 'independent';
type FrameWindow = { start: number; end: number };

const CALLBACK_CAPACITY = 16_384;
const MISMATCH_CAPACITY = 2_048;
const NATIVE_FRAME_SCALE = 2 ** 22;
const NATIVE_FRAME_SPAN = NATIVE_FRAME_SCALE / 2;
const MAX_NATIVE_FRAME = 0x7fff_ffff;
const RENDER_QUANTUM = 128;
const FRAME_RAMP_LOOKAHEAD = 2_048;
const FRAME_PARAM = 'terminalNativeFrame';
const ROW_LIMIT = 15;
const NEIGHBORHOOD_RADIUS = 3;

const header = {
    publication: 0,
    entered: 1,
    exited: 2,
    completedThrough: 3,
    reservedStart: 4,
    reservedEnd: 5,
    nativeReservedStart: 6,
    nativeReservedEnd: 7,
    size: 8,
};
const row = {
    entered: 0,
    exited: 1,
    label: 2,
    quantum: 3,
    leftLength: 4,
    rightLength: 5,
    nativeFirst: 6,
    nativeMiddle: 7,
    nativeLast: 8,
    writes: 9,
    completedBefore: 10,
    completedAfter: 11,
    writerStart: 12,
    size: 13,
};

// The reader distinguishes a published reservation from the two short header updates.
const workletSource = `
    class LoopStationTerminalTapCallbacks {
        constructor(ledger) {
            this.ledger = ledger;
            this.ordinal = 0;
            this.offset = 0;
            this.quantum = 0;
        }

        begin(inputs, quantum, _frontier, writerStart, rawLabel, nativeFirst = -1, nativeMiddle = -1, nativeLast = -1, writes = true, nativeMismatch = false) {
            const ledger = this.ledger;
            const ordinal = ++this.ordinal;
            const offset = ${header.size} + ((ordinal - 1) % ${CALLBACK_CAPACITY}) * ${row.size};
            this.offset = offset;
            this.quantum = quantum;
            Atomics.add(ledger, ${header.publication}, 1);
            Atomics.store(ledger, offset + ${row.entered}, 0);
            Atomics.store(ledger, offset + ${row.exited}, 0);
            ledger[offset + ${row.label}] = rawLabel;
            ledger[offset + ${row.writerStart}] = writerStart;
            ledger[offset + ${row.quantum}] = quantum;
            ledger[offset + ${row.leftLength}] = inputs[0]?.[0]?.length ?? 0;
            ledger[offset + ${row.rightLength}] = inputs[0]?.[1]?.length ?? 0;
            ledger[offset + ${row.nativeFirst}] = nativeFirst;
            ledger[offset + ${row.nativeMiddle}] = nativeMiddle;
            ledger[offset + ${row.nativeLast}] = nativeLast;
            ledger[offset + ${row.completedBefore}] = ledger[${header.completedThrough}];
            ledger[${header.entered}] = ordinal;
            ledger[${header.reservedStart}] = writes ? writerStart : 0;
            ledger[${header.reservedEnd}] = writes ? writerStart + quantum : 0;
            ledger[${header.nativeReservedStart}] = nativeMismatch ? nativeFirst : 0;
            ledger[${header.nativeReservedEnd}] = nativeMismatch ? nativeFirst + quantum : 0;
            Atomics.store(ledger, offset + ${row.entered}, ordinal);
            Atomics.add(ledger, ${header.publication}, 1);
        }

        complete(frontier, writes = this.quantum) {
            const { ledger, offset, ordinal } = this;
            Atomics.add(ledger, ${header.publication}, 1);
            if (writes > 0) {
                ledger[${header.completedThrough}] = Math.max(ledger[${header.completedThrough}], frontier);
            }
            ledger[offset + ${row.writes}] = writes;
            ledger[offset + ${row.completedAfter}] = ledger[${header.completedThrough}];
            Atomics.store(ledger, offset + ${row.exited}, ordinal);
            ledger[${header.exited}] = ordinal;
            ledger[${header.reservedStart}] = 0;
            ledger[${header.reservedEnd}] = 0;
            ledger[${header.nativeReservedStart}] = 0;
            ledger[${header.nativeReservedEnd}] = 0;
            Atomics.add(ledger, ${header.publication}, 1);
        }
    }

    class LoopStationTerminalMonitor extends AudioWorkletProcessor {
        static get parameterDescriptors() {
            return [{ name: '${FRAME_PARAM}', defaultValue: 0, automationRate: 'a-rate' }];
        }

        constructor({ processorOptions: { pcm, stamps, ledger, nativeAnchor, mismatchPcm, mismatchOrdinals } }) {
            super();
            this.pcm = pcm;
            this.stamps = stamps;
            this.callbacks = new LoopStationTerminalTapCallbacks(ledger);
            this.nativeAnchor = nativeAnchor;
            this.clock = createWorkletFrameClock();
            this.mismatchPcm = mismatchPcm;
            this.mismatchOrdinals = mismatchOrdinals;
        }

        process(inputs, [[silence]], parameters) {
            const quantum = silence.length;
            const rawLabel = currentFrame;
            const writerStart = advanceWorkletFrameClock(this.clock, rawLabel, quantum);
            const left = inputs[0]?.[0];
            const right = inputs[0]?.[1];
            const phase = parameters.${FRAME_PARAM};
            const middle = Math.floor(quantum / 2);
            const last = quantum - 1;
            const nativeStart = Atomics.load(this.nativeAnchor, 0);
            const inRamp = nativeStart > 0 && phase?.length === quantum && phase[0] > 0 && phase[last] < 0.5;
            const nativeFirst = inRamp ? Math.round(phase[0] * ${NATIVE_FRAME_SCALE}) + nativeStart : -1;
            const nativeMiddle = inRamp ? Math.round(phase[middle] * ${NATIVE_FRAME_SCALE}) + nativeStart : -1;
            const nativeLast = inRamp ? Math.round(phase[last] * ${NATIVE_FRAME_SCALE}) + nativeStart : -1;
            const writes = left?.length === quantum && right?.length === quantum;
            const nativeMismatch = writes && nativeFirst >= 0 &&
                (nativeFirst !== rawLabel || nativeFirst !== writerStart) &&
                nativeMiddle === nativeFirst + middle && nativeLast === nativeFirst + last;
            this.callbacks.begin(inputs, quantum, 0, writerStart, rawLabel, nativeFirst, nativeMiddle, nativeLast, writes, nativeMismatch);
            if (!writes) {
                this.callbacks.complete(0, 0);
                return true;
            }

            const { pcm, stamps, mismatchPcm, mismatchOrdinals } = this;
            for (let i = 0; i < quantum; i++) {
                const frame = writerStart + i;
                const slot = frame % stamps.length;
                Atomics.store(stamps, slot, 0);
                pcm[slot * 2] = left[i];
                pcm[slot * 2 + 1] = right[i];
                Atomics.store(stamps, slot, frame + 1);
            }
            if (nativeMismatch) {
                for (let i = 0; i < quantum; i++) {
                    const slot = (nativeFirst + i) % mismatchOrdinals.length;
                    mismatchPcm[slot * 2] = left[i];
                    mismatchPcm[slot * 2 + 1] = right[i];
                    Atomics.store(mismatchOrdinals, slot, this.callbacks.ordinal);
                }
            }
            this.callbacks.complete(writerStart + quantum);
            return true;
        }
    }
    registerProcessor('loop-station-terminal-monitor', LoopStationTerminalMonitor);
`;

function sharedInts(length: number): Int32Array {
    return new Int32Array(new SharedArrayBuffer(length * Int32Array.BYTES_PER_ELEMENT));
}

function sharedPcm(length: number): Float32Array {
    return new Float32Array(new SharedArrayBuffer(length * Float32Array.BYTES_PER_ELEMENT));
}

function beginWriterRead(ledger: Int32Array, target: Int32Array, offset: number): void {
    target[offset] = Atomics.load(ledger, header.publication);
    for (let field = 1; field < header.size; field++) {
        target[offset + field] = ledger[field];
    }
}

const WRITER_READ_WIDTH = header.size + 1;

function finishWriterRead(ledger: Int32Array, target: Int32Array, offset: number): void {
    target[offset + header.size] = Atomics.load(ledger, header.publication);
}

function writerBounds(values: Int32Array, offset: number) {
    const before = values[offset];
    const after = values[offset + header.size];
    const stable = before === after && before % 2 === 0;
    const entered = values[offset + header.entered];
    const exited = values[offset + header.exited];
    const start = values[offset + header.reservedStart];
    const end = values[offset + header.reservedEnd];
    const nativeStart = values[offset + header.nativeReservedStart];
    const nativeEnd = values[offset + header.nativeReservedEnd];
    return {
        publication: { before, after },
        status: stable ? ('stable' as const) : ('unstable' as const),
        entered,
        exited,
        completedThrough: values[offset + header.completedThrough],
        reservation: entered > exited && end > start ? { start, end } : null,
        nativeReservation: entered > exited && nativeEnd > nativeStart ? { start: nativeStart, end: nativeEnd } : null,
    };
}
type WriterBounds = ReturnType<typeof writerBounds>;

function rowOffset(ordinal: number): number {
    return header.size + ((ordinal - 1) % CALLBACK_CAPACITY) * row.size;
}

function nativeFrame(first: number, middle: number, last: number, quantum: number): number {
    return first >= 0 && quantum > 0 && middle === first + Math.floor(quantum / 2) && last === first + quantum - 1
        ? first
        : -1;
}

function readCallback(ledger: Int32Array, ordinal: number, bounds: WriterBounds) {
    const offset = rowOffset(ordinal);
    if (Atomics.load(ledger, offset + row.entered) !== ordinal) {
        return null;
    }
    const completed = ordinal <= bounds.exited && Atomics.load(ledger, offset + row.exited) === ordinal;
    const rawLabel = ledger[offset + row.label];
    const quantum = ledger[offset + row.quantum];
    const first = ledger[offset + row.nativeFirst];
    const middle = ledger[offset + row.nativeMiddle];
    const last = ledger[offset + row.nativeLast];
    const record = {
        entryOrdinal: ordinal,
        exitOrdinal: completed ? ordinal : null,
        rawLabel,
        writerStart: ledger[offset + row.writerStart],
        quantum,
        native: { first, middle, last, validated: nativeFrame(first, middle, last, quantum) >= 0 },
        inputLengths: { left: ledger[offset + row.leftLength], right: ledger[offset + row.rightLength] },
        writtenFrames: completed ? ledger[offset + row.writes] : null,
        completedBefore: ledger[offset + row.completedBefore],
        completedAfter: completed ? ledger[offset + row.completedAfter] : null,
    };
    return Atomics.load(ledger, offset + row.entered) === ordinal ? record : null;
}
type CallbackRow = NonNullable<ReturnType<typeof readCallback>>;

type NearbyOrdinal = { before: number; covering: number; after: number; beforeEnd: number; afterStart: number };

function emptyNearbyOrdinal(): NearbyOrdinal {
    return { before: 0, covering: 0, after: 0, beforeEnd: -1, afterStart: Infinity };
}

function noteNearby(nearest: NearbyOrdinal, frame: number, ordinal: number, start: number, quantum: number): void {
    if (start < 0 || quantum <= 0) {
        return;
    }
    const end = start + quantum;
    if (end <= frame && end > nearest.beforeEnd) {
        nearest.before = ordinal;
        nearest.beforeEnd = end;
    } else if (start > frame && start < nearest.afterStart) {
        nearest.after = ordinal;
        nearest.afterStart = start;
    } else if (start <= frame && end > frame && nearest.covering === 0) {
        nearest.covering = ordinal;
    }
}

function callbackNeighborhood(ledger: Int32Array, frame: number, bounds: WriterBounds) {
    const firstRetained = Math.max(1, bounds.entered - CALLBACK_CAPACITY + 1);
    const label = emptyNearbyOrdinal();
    const writer = emptyNearbyOrdinal();
    const native = emptyNearbyOrdinal();
    let lostRow = false;
    for (let ordinal = bounds.entered; ordinal >= firstRetained; ordinal--) {
        const offset = rowOffset(ordinal);
        if (Atomics.load(ledger, offset + row.entered) !== ordinal) {
            lostRow = true;
            continue;
        }
        const rawLabel = ledger[offset + row.label];
        const writerStart = ledger[offset + row.writerStart];
        const quantum = ledger[offset + row.quantum];
        const decoded = nativeFrame(
            ledger[offset + row.nativeFirst],
            ledger[offset + row.nativeMiddle],
            ledger[offset + row.nativeLast],
            quantum
        );
        if (Atomics.load(ledger, offset + row.entered) !== ordinal) {
            lostRow = true;
            continue;
        }
        noteNearby(label, frame, ordinal, rawLabel, quantum);
        noteNearby(writer, frame, ordinal, writerStart, quantum);
        noteNearby(native, frame, ordinal, decoded, quantum);
    }
    const anchors = [
        native.covering,
        native.before,
        native.after,
        writer.covering,
        writer.before,
        writer.after,
        label.covering,
        label.before,
        label.after,
    ];
    const ordinals = new Set(anchors.filter((ordinal) => ordinal > 0));
    for (const ordinal of anchors) {
        if (ordinal === 0) {
            continue;
        }
        for (const next of [ordinal - 1, ordinal + 1]) {
            if (ordinals.size < ROW_LIMIT && next >= firstRetained && next <= bounds.entered) {
                ordinals.add(next);
            }
        }
    }
    const rows: CallbackRow[] = [];
    for (const ordinal of Array.from(ordinals).sort((a, b) => a - b)) {
        const callback = readCallback(ledger, ordinal, bounds);
        if (callback) {
            rows.push(callback);
        } else {
            lostRow = true;
        }
    }
    const bracketed = writer.covering > 0 || (writer.before > 0 && writer.after > 0);
    let status: 'unstable' | 'lapped' | 'unavailable' | 'retained' = 'retained';
    if (bounds.status === 'unstable') {
        status = 'unstable';
    } else if (lostRow || (firstRetained > 1 && !bracketed)) {
        status = 'lapped';
    } else if (bounds.entered === 0 || ordinals.size === 0) {
        status = 'unavailable';
    }
    return {
        status,
        firstRetained,
        latestEntered: bounds.entered,
        label: { before: label.before, covering: label.covering, after: label.after },
        writer: { before: writer.before, covering: writer.covering, after: writer.after },
        native: { before: native.before, covering: native.covering, after: native.after },
        rows,
    };
}
type CallbackNeighborhood = ReturnType<typeof callbackNeighborhood>;

function coversSlot(reservation: FrameWindow | null, frame: number, capacity: number): boolean {
    if (!reservation) {
        return false;
    }
    const delta = (((frame - reservation.start) % capacity) + capacity) % capacity;
    return reservation.start + delta < reservation.end;
}

function slotDisposition(frame: number, before: number, after: number, capacity: number, bounds: WriterBounds) {
    if (bounds.status !== 'stable') {
        return 'unstable';
    }
    if (coversSlot(bounds.reservation, frame, capacity)) {
        return 'transient-reservation';
    }
    if (before !== after) {
        return 'unstable';
    }
    if (before === frame + 1 && frame < bounds.completedThrough) {
        return 'retained';
    }
    const alias = before - 1;
    if (alias > frame && alias < bounds.completedThrough && (alias - frame) % capacity === 0) {
        return 'overwritten';
    }
    if (frame < bounds.completedThrough - capacity) {
        return 'outside-retention';
    }
    return before === 0 ? 'absent' : 'unexpected-stamp';
}

function nearbyFrames(frame: number): number[] {
    return Array.from(
        { length: 2 * NEIGHBORHOOD_RADIUS + 1 },
        (_, index) => frame - NEIGHBORHOOD_RADIUS + index
    ).filter((candidate) => candidate >= 0);
}

function readSlots(tap: PcmTap, name: TapName, capacity: number, frames: readonly number[]) {
    const channels = name === 'primary' ? 6 : 2;
    const stampOffset = name === 'primary' ? 1 : 0;
    return frames.map((frame) => {
        const slot = frame % capacity;
        const before = Atomics.load(tap.stamps, slot + stampOffset);
        const left = tap.pcm[slot * channels];
        const right = tap.pcm[slot * channels + 1];
        const after = Atomics.load(tap.stamps, slot + stampOffset);
        return { frame, slot, before, after, left, right };
    });
}

function attributeSlots(samples: ReturnType<typeof readSlots>, capacity: number, bounds: WriterBounds) {
    return samples.map(({ frame, slot, before, after, left, right }) => {
        const disposition = slotDisposition(frame, before, after, capacity, bounds);
        return {
            frame,
            slot,
            expectedStamp: frame + 1,
            stampBefore: before,
            stampAfter: after,
            disposition,
            pcm: disposition === 'retained' ? { left, right } : null,
        };
    });
}

function adjacentGap(neighborhood: CallbackNeighborhood, frame: number, coordinate: 'writer' | 'native'): boolean {
    if (neighborhood.status !== 'retained') {
        return false;
    }
    const anchors = neighborhood[coordinate];
    const previous = neighborhood.rows.find(({ entryOrdinal }) => entryOrdinal === anchors.before);
    const next = neighborhood.rows.find(({ entryOrdinal }) => entryOrdinal === anchors.after);
    if (
        anchors.covering > 0 ||
        !previous?.exitOrdinal ||
        !next?.exitOrdinal ||
        previous.exitOrdinal + 1 !== next.exitOrdinal
    ) {
        return false;
    }
    const previousStart = coordinate === 'native' ? previous.native.first : previous.writerStart;
    const nextStart = coordinate === 'native' ? next.native.first : next.writerStart;
    return previousStart + previous.quantum <= frame && frame < nextStart;
}

function hasRepeatedLabel(neighborhood: CallbackNeighborhood, covering: CallbackRow): boolean {
    return neighborhood.rows.some((neighbor) => {
        if (!neighbor.exitOrdinal || !neighbor.native.validated || neighbor.rawLabel !== covering.rawLabel) {
            return false;
        }
        if (neighbor.exitOrdinal + 1 === covering.exitOrdinal) {
            return neighbor.native.last + 1 === covering.native.first;
        }
        return (
            covering.exitOrdinal !== null &&
            covering.exitOrdinal + 1 === neighbor.exitOrdinal &&
            covering.native.last + 1 === neighbor.native.first
        );
    });
}

type MonitorRead = {
    frame: number;
    channel: StereoChannel;
    primaryStamp: number;
    independentStamp: number;
    sample: number;
};

type ComparisonWindows = { first: FrameWindow; second: FrameWindow; replay: FrameWindow };

export function createTerminalMonitorWitness(capacity: number) {
    const primaryCallbacks = sharedInts(header.size + CALLBACK_CAPACITY * row.size);
    const independentCallbacks = sharedInts(primaryCallbacks.length);
    const mismatchPcm = sharedPcm(MISMATCH_CAPACITY * 2);
    const mismatchOrdinals = sharedInts(MISMATCH_CAPACITY);
    const independent = { pcm: sharedPcm(capacity * 2), stamps: sharedInts(capacity) };

    return { workletSource, primaryCallbacks, connect };

    function connect(context: AudioContext, monitor: AudioNode, primary: PcmTap) {
        const nativeAnchor = sharedInts(1);
        const node = new AudioWorkletNode(context, 'loop-station-terminal-monitor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            channelCount: 2,
            channelCountMode: 'explicit',
            processorOptions: {
                ...independent,
                ledger: independentCallbacks,
                nativeAnchor,
                mismatchPcm,
                mismatchOrdinals,
            },
        });
        const phase = node.parameters.get(FRAME_PARAM);
        if (phase) {
            const rate = context.sampleRate;
            const firstFrame =
                Math.ceil((context.currentTime * rate) / RENDER_QUANTUM) * RENDER_QUANTUM + FRAME_RAMP_LOOKAHEAD;
            const lastFrame = firstFrame + NATIVE_FRAME_SPAN;
            if (Number.isSafeInteger(firstFrame) && firstFrame > 0 && lastFrame <= MAX_NATIVE_FRAME) {
                const startTime = firstFrame / rate;
                phase.setValueAtTime(0, startTime);
                phase.linearRampToValueAtTime(0.5, lastFrame / rate);
                // Web Audio can clamp automation scheduled in the past to its current clock.
                if (context.currentTime < startTime) {
                    Atomics.store(nativeAnchor, 0, firstFrame);
                }
            }
        }
        const monitorPull = context.createGain();
        monitorPull.gain.value = 0;
        node.connect(monitorPull).connect(context.destination);
        monitor.connect(node, 0, 0);
        return monitorReader(primary, nativeAnchor);
    }

    function monitorReader(primary: PcmTap, nativeAnchor: Int32Array) {
        const fallback: { count: number; first: MonitorRead | null; last: MonitorRead | null } = {
            count: 0,
            first: null,
            last: null,
        };
        const olderBounds = new Int32Array(2 * WRITER_READ_WIDTH);
        let olderFrame = -1;
        let olderChannel: StereoChannel = 0;
        let olderWinner: TapName = 'primary';
        let olderSample = 0;
        let olderPrimaryStamp = 0;
        let olderIndependentStamp: number | null = null;
        let olderPrimaryStampAfter = 0;
        let olderIndependentStampAfter: number | null = null;
        let windows: ComparisonWindows | null = null;
        let receipt: ReturnType<typeof collectGap> | null = null;

        return { read, readFirstRepeat, readComparedRepeat, beginComparison, stampGap: () => receipt, fallback };

        function beginComparison(first: number, second: number, replay: number, period: number): void {
            windows = {
                first: { start: first, end: first + period },
                second: { start: second, end: second + period },
                replay: { start: replay, end: replay + period },
            };
        }

        function openBounds(target: Int32Array): void {
            beginWriterRead(primaryCallbacks, target, 0);
            beginWriterRead(independentCallbacks, target, WRITER_READ_WIDTH);
        }

        function closeBounds(target: Int32Array): void {
            finishWriterRead(independentCallbacks, target, WRITER_READ_WIDTH);
            finishWriterRead(primaryCallbacks, target, 0);
        }

        function readFirstRepeat(frame: number, channel: StereoChannel, phase: number): number {
            openBounds(olderBounds);
            olderFrame = -1;
            return read(frame, channel, phase, true);
        }

        function readComparedRepeat(frame: number, channel: StereoChannel, phase: number): number {
            return read(frame, channel, phase);
        }

        function read(frame: number, channel: StereoChannel, phase?: number, keepReference = false): number {
            const slot = frame % capacity;
            const expectedStamp = frame + 1;
            const primaryStamp = Atomics.load(primary.stamps, slot + 1);
            if (primaryStamp === expectedStamp) {
                const sample = primary.pcm[slot * 6 + channel];
                if (keepReference) {
                    remember(frame, channel, 'primary', sample, primaryStamp, null, null);
                }
                return sample;
            }
            const independentStamp = Atomics.load(independent.stamps, slot);
            const sample = independent.pcm[slot * 2 + channel];
            const independentStampAfter =
                independentStamp === expectedStamp ? Atomics.load(independent.stamps, slot) : null;
            if (independentStamp !== expectedStamp || independentStampAfter !== expectedStamp) {
                const failure = new Error(
                    `Missing rendered monitor sample at frame ${frame} on channel ${channel} (primary stamp ${primaryStamp}, independent stamp ${independentStamp})`
                );
                if (phase !== undefined && windows) {
                    try {
                        receipt = collectGap(
                            frame,
                            channel,
                            phase,
                            windows,
                            primaryStamp,
                            independentStamp,
                            independentStampAfter
                        );
                    } catch {
                        receipt = null;
                    }
                }
                throw failure;
            }
            if (keepReference) {
                remember(frame, channel, 'independent', sample, primaryStamp, independentStamp, independentStampAfter);
            }
            const observation = { frame, channel, primaryStamp, independentStamp, sample };
            fallback.count++;
            fallback.first ??= observation;
            fallback.last = observation;
            return sample;
        }

        function remember(
            frame: number,
            channel: StereoChannel,
            winner: TapName,
            value: number,
            primaryStamp: number,
            independentStamp: number | null,
            independentStampAfter: number | null
        ): void {
            olderPrimaryStampAfter = Atomics.load(primary.stamps, (frame % capacity) + 1);
            closeBounds(olderBounds);
            olderFrame = frame;
            olderChannel = channel;
            olderWinner = winner;
            olderSample = value;
            olderPrimaryStamp = primaryStamp;
            olderIndependentStamp = independentStamp;
            olderIndependentStampAfter = independentStampAfter;
        }

        function olderReference(frame: number, channel: StereoChannel) {
            if (olderFrame !== frame || olderChannel !== channel) {
                return null;
            }
            const primaryBounds = writerBounds(olderBounds, 0);
            const independentBounds = writerBounds(olderBounds, WRITER_READ_WIDTH);
            const primaryWon = olderWinner === 'primary';
            const stampBefore = primaryWon ? olderPrimaryStamp : (olderIndependentStamp ?? 0);
            const stampAfter = primaryWon ? olderPrimaryStampAfter : (olderIndependentStampAfter ?? 0);
            const bounds = primaryWon ? primaryBounds : independentBounds;
            const verified = slotDisposition(frame, stampBefore, stampAfter, capacity, bounds) === 'retained';
            return {
                frame,
                channel,
                winner: olderWinner,
                admittedSample: olderSample,
                pcmVerified: verified,
                primaryStamp: olderPrimaryStamp,
                primaryStampAfter: olderPrimaryStampAfter,
                independentStamp: olderIndependentStamp,
                independentStampAfter: olderIndependentStampAfter,
                primaryBounds,
                independentBounds,
            };
        }

        function collectGap(
            frame: number,
            channel: StereoChannel,
            phase: number,
            comparedWindows: ComparisonWindows,
            primaryStamp: number,
            independentStamp: number,
            independentStampAfter: number | null
        ) {
            const frames = nearbyFrames(frame);
            const values = new Int32Array(2 * WRITER_READ_WIDTH);
            openBounds(values);
            const primarySlots = readSlots(primary, 'primary', capacity, frames);
            const independentSlots = readSlots(independent, 'independent', capacity, frames);
            const mismatchSamples = frames.map((nativeFrame) => {
                const slot = nativeFrame % mismatchOrdinals.length;
                const before = Atomics.load(mismatchOrdinals, slot);
                const left = mismatchPcm[slot * 2];
                const right = mismatchPcm[slot * 2 + 1];
                return { frame: nativeFrame, before, after: Atomics.load(mismatchOrdinals, slot), left, right };
            });
            closeBounds(values);
            const primaryBounds = writerBounds(values, 0);
            const independentBounds = writerBounds(values, WRITER_READ_WIDTH);
            const primaryRows = callbackNeighborhood(primaryCallbacks, frame, primaryBounds);
            const independentRows = callbackNeighborhood(independentCallbacks, frame, independentBounds);
            const primarySamples = attributeSlots(primarySlots, capacity, primaryBounds);
            const independentSamples = attributeSlots(independentSlots, capacity, independentBounds);
            const covering = independentRows.rows.find(
                ({ entryOrdinal }) => entryOrdinal === independentRows.native.covering
            );
            const mismatch = mismatchSamples.map(({ frame, before, after, left, right }) => {
                const owner = independentRows.rows.find(({ entryOrdinal }) => entryOrdinal === before);
                const valid =
                    independentBounds.status === 'stable' &&
                    !coversSlot(independentBounds.nativeReservation, frame, mismatchOrdinals.length) &&
                    before === after &&
                    owner?.exitOrdinal === before &&
                    owner.native.validated &&
                    (owner.native.first !== owner.rawLabel || owner.native.first !== owner.writerStart) &&
                    owner.writtenFrames === owner.quantum &&
                    owner.native.first <= frame &&
                    frame <= owner.native.last;
                return { frame, ordinalBefore: before, ordinalAfter: after, pcm: valid ? { left, right } : null };
            });
            const targetSlots = {
                primary: primarySamples.find((sample) => sample.frame === frame)?.disposition,
                independent: independentSamples.find((sample) => sample.frame === frame)?.disposition,
            };
            const dispositions = Object.values(targetSlots);
            let diagnosis = 'inconclusive';
            if (dispositions.includes('overwritten') || dispositions.includes('outside-retention')) {
                diagnosis = 'overwrite-or-expiry';
            } else if (dispositions.includes('transient-reservation')) {
                diagnosis = 'transient-reservation';
            } else if (
                primaryRows.status === 'retained' &&
                independentRows.status === 'retained' &&
                primaryRows.writer.covering === 0 &&
                independentRows.writer.covering === 0 &&
                covering?.exitOrdinal &&
                covering.writtenFrames === covering.quantum &&
                hasRepeatedLabel(independentRows, covering) &&
                mismatch.some(
                    (sample) =>
                        sample.frame === frame && sample.ordinalBefore === covering.exitOrdinal && sample.pcm !== null
                )
            ) {
                diagnosis = 'repeated-label-with-native-stereo';
            } else if (independentRows.status === 'retained' && covering?.exitOrdinal && covering.writtenFrames === 0) {
                diagnosis = 'entered-with-malformed-stereo';
            } else if (
                adjacentGap(primaryRows, frame, 'writer') &&
                adjacentGap(independentRows, frame, 'writer') &&
                adjacentGap(independentRows, frame, 'native')
            ) {
                diagnosis = 'missing-observer-callback';
            }
            const nativeStart = Atomics.load(nativeAnchor, 0);
            return {
                frame,
                channel,
                phase,
                capacity,
                diagnosis,
                diagnosticTargetSlots: targetSlots,
                windows: comparedWindows,
                original: { expectedStamp: frame + 1, primaryStamp, independentStamp, independentStampAfter },
                olderSamePhase: olderReference(comparedWindows.first.start + phase, channel),
                nativeClock: {
                    status: nativeStart > 0 ? 'calibrated' : 'unavailable',
                    start: nativeStart > 0 ? nativeStart : null,
                    end: nativeStart > 0 ? nativeStart + NATIVE_FRAME_SPAN : null,
                    mismatchCapacity: MISMATCH_CAPACITY,
                },
                primary: { bounds: primaryBounds, callbacks: primaryRows, samples: primarySamples },
                independent: {
                    bounds: independentBounds,
                    callbacks: independentRows,
                    samples: independentSamples,
                    nativeMismatch: mismatch,
                },
            };
        }
    }
}
