import { createMidiError } from '../errors/MidiError';
import { type MidiCC, type MidiNote } from '../models/MidiNote';

type ParsedTrack = {
    name: string;
    notes: MidiNote[];
    ccs: MidiCC[];
    endTick: number;
};

type TimingOrigin = {
    tick: number;
    beat: number;
    sourceTrackIndex: number;
    eventOrdinal: number;
};

type TimingEvent =
    | (TimingOrigin & { kind: 'tempo'; microsecondsPerQuarterNote: number })
    | (TimingOrigin & {
          kind: 'meter';
          numerator: number;
          denominatorExponent: number;
          clocksPerClick: number;
          notated32ndsPerQuarter: number;
      });

type ReadMidiFileResult = {
    /** The track count the file's header declared, recovered or not. */
    declaredTrackCount: number;
    tracks: ParsedTrack[];
    /** True when the parse recovered less than the header declared. */
    truncated: boolean;
    /** Explicit file timing only; completeness describes parsing, not whether project timing can adopt it. */
    timing: { format: 0 | 1; ticksPerBeat: number; events: TimingEvent[]; complete: boolean };
};

type WorkerResponse =
    | {
          type: 'parsed';
          tracks: ParsedTrack[];
          ticksPerBeat: number;
          tempo: number;
          declaredTrackCount: number;
          truncated: boolean;
          timing: ReadMidiFileResult['timing'];
      }
    | { type: 'error'; message: string };

const MIDI_IMPORT_TIMEOUT_MS = 30_000;

export function parseMidiBuffer(buffer: ArrayBuffer): Promise<ReadMidiFileResult> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('../workers/midiImportWorker.ts', import.meta.url), {
            type: 'module',
        });
        let settled = false;
        const timeoutId = setTimeout(() => {
            finish(() => reject(createMidiError(`MIDI import timed out after ${MIDI_IMPORT_TIMEOUT_MS} ms`)));
        }, MIDI_IMPORT_TIMEOUT_MS);

        function finish(settle: () => void): void {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timeoutId);
            worker.onmessage = null;
            worker.onerror = null;
            worker.removeEventListener('messageerror', onMessageError);
            worker.terminate();
            settle();
        }

        worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
            const msg = event.data;
            switch (msg.type) {
                case 'parsed':
                    finish(() =>
                        resolve({
                            declaredTrackCount: msg.declaredTrackCount,
                            tracks: msg.tracks,
                            truncated: msg.truncated,
                            timing: msg.timing,
                        })
                    );
                    break;
                case 'error':
                    finish(() => reject(createMidiError(msg.message)));
                    break;
            }
        };
        worker.onerror = (err) => {
            finish(() => reject(createMidiError(err.message || 'MIDI import worker crashed')));
        };
        function onMessageError(): void {
            finish(() => reject(createMidiError('MIDI import worker sent an unreadable message')));
        }
        worker.addEventListener('messageerror', onMessageError);
        try {
            worker.postMessage({ type: 'parse', buffer }, [buffer]);
        } catch (error) {
            finish(() => {
                if (error instanceof Error) {
                    reject(error);
                    return;
                }
                reject(new Error('MIDI import worker could not receive the request', { cause: error }));
            });
        }
    });
}
