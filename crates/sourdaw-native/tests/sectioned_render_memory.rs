//! The sectioned render's real retained memory, measured by a counting global
//! allocator rather than read back from the session's own report.
//!
//! One binary, one test, so the allocator sees only this process's work. A
//! short and a four-times-longer empty-batch programme are begun and pulled
//! to completion through the public `begin_graph_offline` /
//! `next_graph_offline_section` entry points. The longer programme's peak
//! growth over the shorter one must stay within the fixed section's budget: a
//! whole-programme buffer or copy added anywhere in the session or its worker
//! would scale with programme length and fail here even if the hand-written
//! retained-memory report were left untouched.
//!
//! The destination `AudioBuffer` of a real export still scales with the output
//! length and is outside this measurement; what is measured is the native
//! session, its worker, and the per-reply byte buffer.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::json;
use sourdaw_native::commands::graph::{begin_graph_offline, next_graph_offline_section};
use sourdaw_native::host::plugin_window::NoWindowHost;
use sourdaw_native::host::ui_thread::UiThread;
use sourdaw_native::state::AppState;

/// Mirrors `OFFLINE_SECTION_FRAMES` in `commands/graph.rs`; the TypeScript
/// mirror is pinned to the Rust declaration by `constants.spec.ts`.
const SECTION_FRAMES: usize = 1_048_576;
const SAMPLE_RATE: f64 = 48_000.0;

struct CountingAllocator;

static LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static PEAK_BYTES: AtomicUsize = AtomicUsize::new(0);

fn account_allocation(previous: usize, next: usize) {
    let live = if next >= previous {
        LIVE_BYTES.fetch_add(next - previous, Ordering::SeqCst) + (next - previous)
    } else {
        LIVE_BYTES.fetch_sub(previous - next, Ordering::SeqCst) - (previous - next)
    };
    PEAK_BYTES.fetch_max(live, Ordering::SeqCst);
}

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc(layout) };
        if !pointer.is_null() {
            let size = layout.size();
            let live = LIVE_BYTES.fetch_add(size, Ordering::SeqCst) + size;
            PEAK_BYTES.fetch_max(live, Ordering::SeqCst);
        }
        pointer
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let pointer = unsafe { System.alloc_zeroed(layout) };
        if !pointer.is_null() {
            let size = layout.size();
            let live = LIVE_BYTES.fetch_add(size, Ordering::SeqCst) + size;
            PEAK_BYTES.fetch_max(live, Ordering::SeqCst);
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) };
        LIVE_BYTES.fetch_sub(layout.size(), Ordering::SeqCst);
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_pointer = unsafe { System.realloc(pointer, layout, new_size) };
        if !new_pointer.is_null() {
            account_allocation(layout.size(), new_size);
        }
        new_pointer
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

#[derive(Debug)]
struct PhaseMemory {
    peak_growth: usize,
    live_growth: usize,
    sections: usize,
    max_reply_frames: usize,
}

fn reset_peak_to_live() -> usize {
    let baseline = LIVE_BYTES.load(Ordering::SeqCst);
    PEAK_BYTES.store(baseline, Ordering::SeqCst);
    baseline
}

fn peak_growth_since(baseline: usize) -> usize {
    PEAK_BYTES.load(Ordering::SeqCst).saturating_sub(baseline)
}

fn live_growth_since(baseline: usize) -> usize {
    LIVE_BYTES.load(Ordering::SeqCst).saturating_sub(baseline)
}

/// Wait until the worker has dropped its registry clone, which it does only
/// after its renderer, plugin instances and fixed section buffers are gone.
fn wait_until_worker_released(state: &AppState) {
    let started = Instant::now();
    while Arc::strong_count(&state.offline_renders) > 1 {
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "the sectioned worker did not release its registry handle"
        );
        thread::sleep(Duration::from_millis(1));
    }
}

fn empty_batch() -> serde_json::Value {
    json!({ "schemaVersion": 1, "commands": [] })
}

/// Begin an empty-batch programme, pull every section and drop each reply
/// before the next, so only the one reply currently in hand can be live.
async fn measure_phase(label: &str, frames: u32) -> PhaseMemory {
    let state = AppState::default();
    let ui: Arc<dyn UiThread> = Arc::new(NoWindowHost);
    let render_id = format!("sectioned-memory-{label}");
    let batch = empty_batch();

    let baseline = reset_peak_to_live();
    begin_graph_offline(
        batch,
        frames,
        SAMPLE_RATE,
        render_id.clone(),
        None,
        ui,
        &state,
    )
    .await
    .expect("the empty-batch session begins");

    let target = frames as usize;
    let mut delivered = 0usize;
    let mut sections = 0usize;
    let mut max_reply_frames = 0usize;
    while delivered < target {
        let reply = next_graph_offline_section(render_id.clone(), &state)
            .await
            .expect("the next section arrives");
        assert_eq!(
            reply.len() % (2 * std::mem::size_of::<f32>()),
            0,
            "a section reply is whole interleaved stereo frames"
        );
        let reply_frames = reply.len() / (2 * std::mem::size_of::<f32>());
        assert!(reply_frames > 0, "a pulled section carries output");
        assert!(
            delivered + reply_frames <= target,
            "a section reply does not run past the requested programme"
        );
        delivered += reply_frames;
        sections += 1;
        max_reply_frames = max_reply_frames.max(reply_frames);
        // The export consumes one reply before asking for the next; holding
        // none of them is what keeps the caller from being the leak.
        drop(reply);
    }
    assert_eq!(delivered, target, "every requested frame was delivered");

    wait_until_worker_released(&state);
    PhaseMemory {
        peak_growth: peak_growth_since(baseline),
        live_growth: live_growth_since(baseline),
        sections,
        max_reply_frames,
    }
}

#[tokio::test(flavor = "current_thread")]
async fn a_longer_sectioned_programme_retains_no_whole_programme_buffer() {
    let short_frames = SECTION_FRAMES + 1;
    let long_frames = SECTION_FRAMES * 4 + 1;

    // Warm up the process-wide allocation caches once, unmeasured, so the two
    // measured phases start from the same populated world.
    let _warmup = measure_phase("warmup", short_frames as u32).await;

    let short = measure_phase("short", short_frames as u32).await;
    let long = measure_phase("long", long_frames as u32).await;

    eprintln!("sectioned memory short: {short:?}");
    eprintln!("sectioned memory long: {long:?}");

    assert_eq!(
        short.max_reply_frames, SECTION_FRAMES,
        "the short programme's replies reach one full section"
    );
    assert_eq!(
        long.max_reply_frames, SECTION_FRAMES,
        "the long programme's replies are bounded by one section too"
    );
    assert!(
        long.sections > short.sections,
        "the longer programme must actually pull more sections"
    );

    let section_stereo_bytes = SECTION_FRAMES * 2 * std::mem::size_of::<f32>();
    let whole_programme_difference = (long_frames - short_frames) * 2 * std::mem::size_of::<f32>();

    // The only allocation that should grow with the longer programme is none
    // at all in the session: the reply held by the caller is one section and
    // the session holds its fixed pair. Allow a small process-noise budget
    // well below the whole-programme difference a retained copy would add.
    let slack = section_stereo_bytes / 4;
    assert!(
        long.peak_growth <= short.peak_growth + slack,
        "the long programme's peak grew by {} bytes over the short one ({} vs {}), \
         above the {} byte noise budget; a whole-programme copy would add about {} bytes, \
         and the caller-side destination AudioBuffer is outside this measurement",
        long.peak_growth.saturating_sub(short.peak_growth),
        long.peak_growth,
        short.peak_growth,
        slack,
        whole_programme_difference,
    );
    assert!(
        long.live_growth <= slack,
        "the long programme retained {} extra live bytes after its worker released, \
         above the {} byte budget",
        long.live_growth,
        slack,
    );
}
