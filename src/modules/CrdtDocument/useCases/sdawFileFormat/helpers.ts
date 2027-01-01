export /** Magic bytes identifying an .sdaw file. */
const SDAW_MAGIC = new Uint8Array([0x53, 0x44, 0x41, 0x57]); // "SDAW";

/**
 * Current `.sdaw` container format version.
 * Bump only when an older build would misread or harm the binary container, and
 * keep the 2-byte little-endian version field at byte offset 4 so older builds
 * can always read it.
 */
export const FORMAT_VERSION = 1;
