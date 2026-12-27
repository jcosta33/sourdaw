import { describe, expect, it } from 'vitest';

import { loopStationCapturePort } from '../loopStationCapturePort';

describe('loopStationCapturePort', () => {
    it('refuses a read until it is filled, naming the registrar, then answers from the fill', () => {
        expect(() => loopStationCapturePort.read('spec')).toThrow(
            /^spec: .*registerSupportingServicePorts\(\) from #\/app\/registerSupportingServicePorts/
        );

        loopStationCapturePort.configure({ isRecordingEngaged: () => true });

        expect(loopStationCapturePort.read('spec').isRecordingEngaged()).toBe(true);
    });
});
