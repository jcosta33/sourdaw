/**
 * The native offline render's frame bounds.
 *
 * `NATIVE_OFFLINE_RENDER_MAX_FRAMES` mirrors `MAX_OFFLINE_RENDER_FRAMES` in
 * `crates/sourdaw-native/src/commands/graph.rs`: the largest programme a
 * single-reply `render_graph_offline` call accepts, because that reply holds
 * the whole interleaved PCM. It is not an export limit — a longer programme
 * streams through the sectioned render session, whose only frame-count limit
 * is the u32 the wire carries.
 *
 * `NATIVE_OFFLINE_SECTION_FRAMES` mirrors `OFFLINE_SECTION_FRAMES` there: the
 * bounded frames one `next_graph_offline_section` reply may carry, and the
 * shipped one-shot cutoff: only a no-printed-head render whose returned reply
 * and scratch pair fit one section uses `render_graph_offline`; every longer
 * programme and every head-printing render streams.
 */
export const NATIVE_OFFLINE_RENDER_MAX_FRAMES = 48_000 * 600;
export const NATIVE_OFFLINE_SECTION_FRAMES = 1_048_576;
