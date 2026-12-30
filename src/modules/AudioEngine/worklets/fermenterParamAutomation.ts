import type { ParamAutomationSegment, ParamAutomationSchedule } from './fermenterProcessorMessages';

import type { FermenterInstance } from '../wasm/daw_dsp.js';

export type FermenterParamAutomationHost = {
    _instance: FermenterInstance | null;
    _paramAutomation: ParamAutomationSchedule[];
};

function evaluateAutomationSegment(segment: ParamAutomationSegment, frame: number): number {
    if (segment.endFrame <= segment.startFrame || frame >= segment.endFrame) {
        return segment.endValue;
    }
    if (frame > segment.startFrame) {
        const fraction = (frame - segment.startFrame) / (segment.endFrame - segment.startFrame);
        return segment.startValue + (segment.endValue - segment.startValue) * fraction;
    }
    return segment.startValue;
}

export function applyFermenterParamAutomation(host: FermenterParamAutomationHost, frame: number): void {
    const inst = host._instance;
    if (!inst) {
        return;
    }
    const schedules = host._paramAutomation;
    for (let scheduleIndex = 0; scheduleIndex < schedules.length; scheduleIndex++) {
        const schedule = schedules[scheduleIndex];
        if (!schedule) {
            throw new TypeError('Fermenter parameter automation schedule is missing');
        }
        const segments = schedule.segments;
        while (schedule.segmentIndex < segments.length - 1) {
            const currentSegment = segments[schedule.segmentIndex];
            if (!currentSegment) {
                throw new TypeError('Fermenter parameter automation segment is missing');
            }
            if (!(frame >= currentSegment.endFrame)) {
                break;
            }
            schedule.segmentIndex++;
        }
        const segment = segments[schedule.segmentIndex];
        if (!segment) {
            throw new TypeError('Fermenter parameter automation segment is missing');
        }
        const value = evaluateAutomationSegment(segment, frame);
        if (value !== schedule.lastValue) {
            inst.set_param_by_id(schedule.paramId, value);
            schedule.lastValue = value;
        }
    }
}
