//! The sectioned render's fixed working memory and the shipped one-shot
//! reply's worst case, measured by a counting global allocator rather than
//! read back from the session's own report.
//!
//! One binary, one test, so the allocator sees only this process's work. A
//! short (`SECTION_FRAMES + 1`) and a long (`MAX_OFFLINE_RENDER_FRAMES + 1`,
//! past the native one-shot ceiling) empty-batch programme are begun and
//! pulled to completion through the public `begin_graph_offline` /
//! `next_graph_offline_section` entry points. The long programme's peak growth
//! over the short one must stay within the fixed section's budget: a
//! whole-programme buffer or copy added anywhere in the session or its worker
//! would scale with programme length and fail here even if the hand-written
//! retained-memory report were left untouched. A one-shot phase renders
//! exactly `SECTION_FRAMES` with `printsCompensationHead: false` through the
//! public `render_graph_offline` command, holding its returned reply while
//! peak and live growth are read, so the whole reply is in the measurement.
//!
//! This measures the generic native session/worker path these public entry
//! points exercise and the native one-shot render plus its returned reply. It
//! does not measure hosted plugin internal allocations (the batches are
//! empty), TypeScript scratch or reply handling, or the destination
//! `AudioBuffer`, which scales with the output length.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::json;
use sourdaw_native::commands::graph::{
    begin_graph_offline, next_graph_offline_section, render_graph_offline,
};
use sourdaw_native::host::plugin_window::NoWindowHost;
use sourdaw_native::host::ui_thread::UiThread;
use sourdaw_native::state::AppState;

/// Mirrors `OFFLINE_SECTION_FRAMES` in `commands/graph.rs`; the TypeScript
/// mirror is pinned to the Rust declaration by `constants.spec.ts`.
const SECTION_FRAMES: usize = 1_048_576;
/// Mirrors `MAX_OFFLINE_RENDER_FRAMES` in `commands/graph.rs`, the native
/// one-shot ceiling; the long sectioned programme must cross it.
const ONE_SHOT_FRAME_LIMIT: usize = 48_000 * 600;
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

// SAFETY: every request is forwarded unchanged to `System`, which upholds the
// `GlobalAlloc` contract; the only extra work is updating const-initialised
// atomic counters, which neither allocate nor unwind.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: `layout` is the caller's, who must satisfy `GlobalAlloc::alloc`'s contract
        // (non-zero size); it is passed to `System` untouched.
        let pointer = unsafe { System.alloc(layout) };
        if !pointer.is_null() {
            let size = layout.size();
            let live = LIVE_BYTES.fetch_add(size, Ordering::SeqCst) + size;
            PEAK_BYTES.fetch_max(live, Ordering::SeqCst);
        }
        pointer
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        // SAFETY: `layout` is the caller's, who must satisfy `GlobalAlloc::alloc_zeroed`'s
        // contract (non-zero size); it is passed to `System` untouched.
        let pointer = unsafe { System.alloc_zeroed(layout) };
        if !pointer.is_null() {
            let size = layout.size();
            let live = LIVE_BYTES.fetch_add(size, Ordering::SeqCst) + size;
            PEAK_BYTES.fetch_max(live, Ordering::SeqCst);
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        // SAFETY: `GlobalAlloc::dealloc`'s contract makes `pointer` a block this allocator
        // allocated under `layout`, and every allocation and reallocation forwards to
        // `System`, so `System` allocated that block.
        unsafe { System.dealloc(pointer, layout) };
        LIVE_BYTES.fetch_sub(layout.size(), Ordering::SeqCst);
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: `GlobalAlloc::realloc`'s contract makes `pointer` a block this allocator
        // allocated under `layout` and `new_size` non-zero; both are passed to `System`
        // unchanged.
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
    frames: usize,
    sections: usize,
    max_reply_frames: usize,
}

#[derive(Debug)]
struct OneShotMemory {
    peak_growth: usize,
    live_growth: usize,
    reply_frames: usize,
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
async fn measure_phase(label: &str, frames: u32) -> Result<PhaseMemory, String> {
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
    .map_err(|error| format!("the empty-batch session begins: {error}"))?;

    let target = frames as usize;
    let mut delivered = 0usize;
    let mut sections = 0usize;
    let mut max_reply_frames = 0usize;
    while delivered < target {
        let reply = next_graph_offline_section(render_id.clone(), &state)
            .await
            .map_err(|error| format!("the next section arrives: {error}"))?;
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
    Ok(PhaseMemory {
        peak_growth: peak_growth_since(baseline),
        live_growth: live_growth_since(baseline),
        frames: delivered,
        sections,
        max_reply_frames,
    })
}

/// Render one no-head one-shot programme, hold its whole returned reply, and
/// read peak and live growth while it is still held.
async fn measure_one_shot(label: &str, frames: u32) -> Result<OneShotMemory, String> {
    let state = AppState::default();
    let ui: Arc<dyn UiThread> = Arc::new(NoWindowHost);
    let baseline = reset_peak_to_live();
    let reply = render_graph_offline(
        empty_batch(),
        frames,
        SAMPLE_RATE,
        Some(format!("one-shot-memory-{label}")),
        Some(false),
        ui,
        &state,
    )
    .await
    .map_err(|error| format!("the no-head one-shot renders: {error}"))?;
    let reply_frames = reply.len() / (2 * std::mem::size_of::<f32>());
    let measured = OneShotMemory {
        peak_growth: peak_growth_since(baseline),
        live_growth: live_growth_since(baseline),
        reply_frames,
    };
    assert_eq!(reply_frames, frames as usize);
    assert!(
        reply_frames <= SECTION_FRAMES,
        "the one-shot reply must fit one section"
    );
    drop(reply);
    Ok(measured)
}

#[tokio::test(flavor = "current_thread")]
async fn a_longer_sectioned_programme_retains_no_whole_programme_buffer() -> Result<(), String> {
    let short_frames = SECTION_FRAMES + 1;
    let long_frames = ONE_SHOT_FRAME_LIMIT + 1;

    // Warm up both allocation shapes once, unmeasured, so the measured phases
    // start from populated allocation caches.
    let _section_warmup = measure_phase("warmup", short_frames as u32).await?;
    let _one_shot_warmup = measure_one_shot("warmup", SECTION_FRAMES as u32).await?;

    let short = measure_phase("short", short_frames as u32).await?;
    let one_shot = measure_one_shot("one-shot", SECTION_FRAMES as u32).await?;
    let long = measure_phase("long", long_frames as u32).await?;

    eprintln!("sectioned memory short: {short:?}");
    eprintln!("sectioned memory one-shot: {one_shot:?}");
    eprintln!("sectioned memory long: {long:?}");

    assert!(
        long_frames > ONE_SHOT_FRAME_LIMIT,
        "the long phase crosses the native one-shot ceiling"
    );
    assert_eq!(
        short.frames, short_frames,
        "the short phase renders its exact span"
    );
    assert_eq!(
        long.frames, long_frames,
        "the long phase renders its exact span"
    );
    assert_eq!(one_shot.reply_frames, SECTION_FRAMES);
    assert!(
        one_shot.live_growth >= SECTION_FRAMES * 2 * std::mem::size_of::<f32>(),
        "the held one-shot reply is live during the measurement"
    );
    assert!(
        one_shot.peak_growth >= one_shot.live_growth,
        "the one-shot peak includes its live reply"
    );
    assert_eq!(
        short.sections,
        short_frames.div_ceil(SECTION_FRAMES),
        "the short phase's exact pull count"
    );
    assert_eq!(
        long.sections,
        long_frames.div_ceil(SECTION_FRAMES),
        "the long phase's exact pull count"
    );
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
    assert!(
        one_shot.peak_growth <= short.peak_growth + slack,
        "the worst shipped one-shot at the cutoff peaked at {} bytes, above the sectioned \
         short phase's {} bytes plus {} bytes of noise budget; lower the cutoff or route \
         every export through sectioned begin/next if the one-shot path grows past that",
        one_shot.peak_growth,
        short.peak_growth,
        slack,
    );
    assert!(
        one_shot.live_growth <= section_stereo_bytes + slack,
        "the held one-shot reply and its working allocation grew live by {} bytes, above \
         its one-section reply of {} bytes plus {} bytes of noise budget",
        one_shot.live_growth,
        section_stereo_bytes,
        slack,
    );
    Ok(())
}
