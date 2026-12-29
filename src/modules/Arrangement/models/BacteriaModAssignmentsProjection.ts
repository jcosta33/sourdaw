import { type DeviceStateChunk } from './Track';

/** One engine-addressed modulation row, the shape the Bacteria owner's public resolver maps to. */
export type MappedBacteriaModAssignment = { sourceId: number; targetParam: number; amount: number };

/** The Bacteria owner's decode → map projection of a device-state chunk. */
export type BacteriaModAssignmentsProjection = (
    deviceState: DeviceStateChunk | undefined
) => readonly MappedBacteriaModAssignment[] | null;
