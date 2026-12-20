import {
    setInputMonitoringProjectAccess,
    type InputMonitoringProjectAccess,
} from '../stores/inputMonitoringProjectAccess';

/** Register committed-project readers before monitoring starts; a later call replaces them. */
export function configureInputMonitoringProjectAccess(next: InputMonitoringProjectAccess): void {
    setInputMonitoringProjectAccess(next);
}
