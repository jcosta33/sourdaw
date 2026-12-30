//! Cross-thread delivery, backpressure and drain-guard behavior.

use crate::parameter_events::rings::DrainGuard;
use crate::parameter_events::{PluginParameterEvent, PluginParameterEventQueue};

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// The queue's whole purpose is to cross a thread boundary — the plugin
/// pushes on the audio thread and the watcher drains on its own — and every
/// test above it runs both ends on one thread, where the acquire/release
/// pairing that makes a published slot visible is never exercised at all.
///
/// This drives the real topology: one producer thread, one consumer thread,
/// every event accounted for and in order. What it catches everywhere is a
/// producer or consumer that loses, duplicates or reorders under contention.
/// On a weakly-ordered host it also catches the fences themselves — relaxing
/// the write cursor's store/load pair breaks the order assertion here — while
/// a strongly-ordered one may let that mutation through, so the ordering is
/// argued from the acquire/release pairing rather than from this test alone.
#[test]
fn every_event_one_thread_pushes_reaches_the_thread_draining_it_in_order() {
    use std::sync::Arc;

    // Deliberately far more events than slots, so the consumer must actually
    // keep up and the producer must actually see the room it frees.
    const CAPACITY: usize = 16;
    const EVENTS: u32 = 10_000;

    let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
    let producer_queue = Arc::clone(&queue);

    let producer = std::thread::spawn(move || {
        let mut sent = 0u32;
        while sent < EVENTS {
            // Retrying a refusal is what the CLAP output-list contract lets
            // a plugin do, and it keeps this test about ordering rather
            // than about how fast the consumer happens to run. Each refusal
            // still bumps the drop counter, which counts refusals rather
            // than losses, so nothing here asserts that counter is zero.
            if producer_queue.push(PluginParameterEvent::value(sent, f64::from(sent))) {
                sent += 1;
            }
        }
    });

    let mut observed = Vec::with_capacity(EVENTS as usize);
    let mut batch = Vec::new();
    while (observed.len() as u32) < EVENTS {
        queue.drain(&mut batch);
        observed.append(&mut batch);
    }
    producer.join().expect("the producer thread finishes");

    assert_eq!(
        observed.len() as u32,
        EVENTS,
        "no event may be lost or duplicated"
    );
    let out_of_order = observed
        .iter()
        .enumerate()
        .find(|(index, event)| event.param_id != *index as u32);
    assert!(
        out_of_order.is_none(),
        "events must arrive in the order the producer pushed them, first break at {:?}",
        out_of_order
    );
}

#[test]
fn concurrent_pushes_from_multiple_threads_deliver_every_distinct_event() {
    use std::sync::{Arc, Barrier};

    const CAPACITY: usize = 64;
    const THREADS: usize = 2;
    const EDITS_PER_THREAD: usize = 400;
    const TOTAL_EDITS: usize = THREADS * EDITS_PER_THREAD;

    for _round in 0..10 {
        let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
        let barrier = Arc::new(Barrier::new(THREADS));
        let remaining = Arc::new(AtomicUsize::new(THREADS));
        let mut handles = vec![];

        for t in 0..THREADS {
            let q = Arc::clone(&queue);
            let b = Arc::clone(&barrier);
            let rem = Arc::clone(&remaining);
            handles.push(std::thread::spawn(move || {
                b.wait();
                for i in 0..EDITS_PER_THREAD {
                    let param_id = (t as u32) * 1000 + (i as u32);
                    let val = f64::from(i as u32);
                    while !q.push(PluginParameterEvent::value(param_id, val)) {
                        std::hint::spin_loop();
                    }
                }
                rem.fetch_sub(1, Ordering::Release);
            }));
        }

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut observed = Vec::new();
        let mut batch = Vec::new();
        while remaining.load(Ordering::Acquire) > 0 || queue.has_pending() {
            assert!(
                std::time::Instant::now() < deadline,
                "timed out draining concurrent MPSC pushes"
            );
            queue.drain(&mut batch);
            observed.append(&mut batch);
            std::hint::spin_loop();
        }

        for h in handles {
            h.join().unwrap();
        }

        queue.drain(&mut batch);
        observed.append(&mut batch);

        assert_eq!(observed.len(), TOTAL_EDITS);

        let mut pairs = HashSet::new();
        for ev in &observed {
            pairs.insert((ev.param_id, ev.value.to_bits()));
        }
        assert_eq!(pairs.len(), TOTAL_EDITS);

        let expected_seq: Vec<u32> = (0..EDITS_PER_THREAD as u32).collect();
        for t in 0..THREADS {
            let seq: Vec<u32> = observed
                .iter()
                .filter(|ev| ev.param_id / 1000 == t as u32)
                .map(|ev| {
                    let idx = ev.param_id % 1000;
                    assert_eq!(ev.value.to_bits(), f64::from(idx).to_bits());
                    idx
                })
                .collect();
            assert_eq!(seq, expected_seq);
        }
    }
}

#[test]
fn concurrent_pushes_under_backpressure_account_for_every_event() {
    use std::sync::{Arc, Barrier};

    const CAPACITY: usize = 64;
    const THREADS: usize = 2;
    const EDITS_PER_THREAD: usize = 400;
    const TOTAL_EDITS: usize = THREADS * EDITS_PER_THREAD;

    for _round in 0..10 {
        let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
        let barrier = Arc::new(Barrier::new(THREADS));
        let mut handles = vec![];

        for t in 0..THREADS {
            let q = Arc::clone(&queue);
            let b = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                b.wait();
                for i in 0..EDITS_PER_THREAD {
                    let param_id = (t as u32) * 1000 + (i as u32);
                    let val = f64::from(i as u32);
                    let _ = q.push(PluginParameterEvent::value(param_id, val));
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }

        let mut observed = Vec::new();
        let mut batch = Vec::new();
        for _ in 0..1024 {
            if !queue.has_pending() {
                break;
            }
            queue.drain(&mut batch);
            observed.append(&mut batch);
        }
        assert!(!queue.has_pending(), "pending events did not drain");

        let dropped = queue.take_dropped();
        assert_eq!(observed.len() + dropped as usize, TOTAL_EDITS);
        assert!(observed.len() <= CAPACITY);
        assert!(dropped > 0);

        let mut pairs = HashSet::new();
        for ev in &observed {
            assert!(pairs.insert((ev.param_id, ev.value.to_bits())));
        }
        assert_eq!(pairs.len(), observed.len());

        for t in 0..THREADS {
            let seq: Vec<u32> = observed
                .iter()
                .filter(|ev| ev.param_id / 1000 == t as u32)
                .map(|ev| {
                    let idx = ev.param_id % 1000;
                    assert_eq!(ev.value.to_bits(), f64::from(idx).to_bits());
                    idx
                })
                .collect();
            assert!(seq.windows(2).all(|w| w[0] < w[1]));
        }
    }
}

#[test]
fn drain_guard_refuses_concurrent_acquisition_until_released() {
    let flag = AtomicBool::new(false);
    let guard = DrainGuard::try_acquire(&flag).expect("first acquisition succeeds");
    assert!(DrainGuard::try_acquire(&flag).is_none());
    drop(guard);
    assert!(DrainGuard::try_acquire(&flag).is_some());
}

#[test]
fn concurrent_drains_preserve_all_events_without_duplication() {
    use std::sync::{Arc, Barrier};

    const CAPACITY: usize = 64;
    const TOTAL: u32 = 400;

    let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
    let barrier = Arc::new(Barrier::new(3));
    let done = Arc::new(AtomicBool::new(false));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);

    let producer = {
        let q = Arc::clone(&queue);
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        std::thread::spawn(move || {
            b.wait();
            for id in 0..TOTAL {
                let ev = PluginParameterEvent::value(id, f64::from(id));
                while !q.push(ev) {
                    std::hint::spin_loop();
                }
            }
            d.store(true, Ordering::Release);
        })
    };

    let spawn_consumer = || {
        let q = Arc::clone(&queue);
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        std::thread::spawn(move || {
            b.wait();
            let mut local = Vec::new();
            let mut batch = Vec::new();
            while !d.load(Ordering::Acquire) || q.has_pending() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out draining concurrent consumers"
                );
                q.drain(&mut batch);
                local.append(&mut batch);
                std::hint::spin_loop();
            }
            local
        })
    };

    let c1 = spawn_consumer();
    let c2 = spawn_consumer();

    producer.join().unwrap();
    let mut combined = c1.join().unwrap();
    combined.extend(c2.join().unwrap());
    queue.drain(&mut combined);

    assert_eq!(combined.len(), TOTAL as usize);
    let mut seen = HashSet::with_capacity(TOTAL as usize);
    for ev in &combined {
        assert_eq!(ev.value.to_bits(), f64::from(ev.param_id).to_bits());
        assert!(seen.insert(ev.param_id));
    }
    assert_eq!(seen.len(), TOTAL as usize);
    assert!((0..TOTAL).all(|id| seen.contains(&id)));
}

#[test]
fn concurrent_processor_drains_preserve_all_events_without_duplication() {
    use std::sync::{Arc, Barrier};

    const CAPACITY: usize = 64;
    const TOTAL: u32 = 400;

    let (queue, mut processor_producer) =
        PluginParameterEventQueue::with_processor_producer(CAPACITY);
    let queue = Arc::new(queue);
    let barrier = Arc::new(Barrier::new(3));
    let done = Arc::new(AtomicBool::new(false));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);

    let producer = {
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        std::thread::spawn(move || {
            b.wait();
            for id in 0..TOTAL {
                let ev = PluginParameterEvent::value(id, f64::from(id));
                while !processor_producer.push(ev) {
                    std::hint::spin_loop();
                }
            }
            d.store(true, Ordering::Release);
        })
    };

    let spawn_consumer = || {
        let q = Arc::clone(&queue);
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        std::thread::spawn(move || {
            b.wait();
            let mut local = Vec::new();
            let mut batch = Vec::new();
            while !d.load(Ordering::Acquire) || q.has_pending() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out draining concurrent processor consumers"
                );
                q.drain(&mut batch);
                local.append(&mut batch);
                std::hint::spin_loop();
            }
            local
        })
    };

    let c1 = spawn_consumer();
    let c2 = spawn_consumer();

    producer.join().unwrap();
    let mut combined = c1.join().unwrap();
    combined.extend(c2.join().unwrap());
    queue.drain(&mut combined);

    assert_eq!(combined.len(), TOTAL as usize);
    let mut seen = HashSet::with_capacity(TOTAL as usize);
    for ev in &combined {
        assert_eq!(ev.value.to_bits(), f64::from(ev.param_id).to_bits());
        assert!(seen.insert(ev.param_id));
    }
    assert_eq!(seen.len(), TOTAL as usize);
    assert!((0..TOTAL).all(|id| seen.contains(&id)));
}

#[test]
fn drain_caps_batch_at_capacity_under_continuous_producer() {
    use std::sync::{Arc, Barrier};

    const CAPACITY: usize = 8;
    const MAX_EXTRA: usize = 512;

    for _round in 0..10 {
        let queue = Arc::new(PluginParameterEventQueue::with_capacity(CAPACITY));
        for i in 0..CAPACITY as u32 {
            assert!(queue.push(PluginParameterEvent::value(i, f64::from(i))));
        }

        let barrier = Arc::new(Barrier::new(2));
        let attempts = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));

        let producer = {
            let q = Arc::clone(&queue);
            let b = Arc::clone(&barrier);
            let att = Arc::clone(&attempts);
            let st = Arc::clone(&stop);
            std::thread::spawn(move || {
                b.wait();
                let mut sent_extra = 0usize;
                while sent_extra < MAX_EXTRA && !st.load(Ordering::Acquire) {
                    let id = (CAPACITY + sent_extra) as u32;
                    if q.push(PluginParameterEvent::value(id, f64::from(id))) {
                        sent_extra += 1;
                    } else {
                        att.fetch_add(1, Ordering::Relaxed);
                        std::hint::spin_loop();
                    }
                }
                sent_extra
            })
        };

        barrier.wait();
        while attempts.load(Ordering::Relaxed) == 0 {
            std::hint::spin_loop();
        }

        let mut out = Vec::new();
        queue.drain(&mut out);

        assert!(
            out.len() <= CAPACITY,
            "single drain exceeded ring capacity: {} > {}",
            out.len(),
            CAPACITY
        );
        assert!(!out.is_empty());

        stop.store(true, Ordering::Release);
        let sent_extra = producer.join().unwrap();

        for _ in 0..1024 {
            if !queue.has_pending() {
                break;
            }
            queue.drain(&mut out);
        }
        assert!(!queue.has_pending(), "pending events did not drain");
        assert_eq!(out.len(), CAPACITY + sent_extra);
    }
}
