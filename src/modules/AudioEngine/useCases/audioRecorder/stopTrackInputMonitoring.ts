import { stopTrackInputMonitoring as stopTrackInputMonitoringRepo } from '../../repositories/audioRecorder/stopTrackInputMonitoring';
import { retireNativeInputMonitoring } from '../livePlayback/retireNativeInputMonitoring';

import { forgetInputMonitoringAdmission } from './forgetInputMonitoringAdmission';

export function stopTrackInputMonitoring(trackId: string): void {
    retireNativeInputMonitoring(trackId);
    forgetInputMonitoringAdmission(trackId);
    stopTrackInputMonitoringRepo(trackId);
}
