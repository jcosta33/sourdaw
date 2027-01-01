import { telemetryOwners, telemetryReservations } from '../stores/crumbsTelemetryOwners';

export function retireCrumbsTelemetry(): void {
    telemetryReservations.clear();
    telemetryOwners.clear();
}
