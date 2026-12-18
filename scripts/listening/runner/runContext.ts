import type { Scenario } from '../scenarioTypes';
import type { OutputWatch } from './outputGuard';
import type { RunRecord } from './runRecord';
import type { CalibrationRecord } from './transportDriver';
import type { ElectronApplication, Page } from 'playwright';

export type RunState = {
    calibration: CalibrationRecord | null;
    watch: OutputWatch | null;
    /** The loop the runner set on the ruler, in beats, once verified. */
    loopBeats: { startBeat: number; endBeat: number } | null;
};

export type RunContext = {
    lane: string;
    runDir: string;
    scenario: Scenario;
    page: Page;
    app: ElectronApplication;
    record: RunRecord;
    state: RunState;
    /** Called by the output watchdog; kills the app, restores the output and records the trip. */
    tripOutput: (observed: string) => void;
};
