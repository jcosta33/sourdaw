import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(import.meta.dirname, '../../../../../..');

const RECORDING_ENTRY_POINTS = [
    'modules/Transport/useCases/transportControls/toggleRecording.ts',
    'modules/Transport/useCases/playheadScheduler/schedulerTickRecording.ts',
    'modules/MIDI/useCases/webMidiInput/captureCompensatedRecordingPosition.ts',
    'modules/MIDI/useCases/webMidiInput/resolveRecordingPlacement.ts',
    'modules/Automation/useCases/automationRecording/latencyCompensatedBeat.ts',
    'modules/SessionLauncher/useCases/loopStation/beginLoopStationFirstPass.ts',
    'modules/SessionLauncher/useCases/loopStation/beginLoopStationOverdub.ts',
] as const;

describe('recording mix-latency boundary (#9017)', () => {
    it.each(RECORDING_ENTRY_POINTS)(
        '%s compensates by session mix latency and never imports or references getCompensationDelay',
        (relPath) => {
            const source = readFileSync(join(SRC_ROOT, relPath), 'utf8');
            expect(source).not.toContain('getCompensationDelay');
        }
    );
});
