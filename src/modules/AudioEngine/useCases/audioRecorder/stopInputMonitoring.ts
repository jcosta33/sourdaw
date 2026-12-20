import { stopInputMonitoring as stopInputMonitoringRepo } from '../../repositories/audioRecorder/stopInputMonitoring';
import { retireNativeInputMonitoring } from '../livePlayback/retireNativeInputMonitoring';

import { forgetAllInputMonitoringAdmissions } from './forgetAllInputMonitoringAdmissions';

export function stopInputMonitoring(): void {
    retireNativeInputMonitoring();
    forgetAllInputMonitoringAdmissions();
    stopInputMonitoringRepo();
}
