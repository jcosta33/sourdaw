//! Hosted plugin control gate, unresponsive recovery, UI-thread visits and RT access seam.

use super::super::control::{
    without_stalling_async_worker, ControlGateGuard, ControlVisit, GateWaiter, Landed,
    PluginControlError, PluginControlRefusal,
};
use super::super::pending_parameters::PendingParameterQueue;
#[cfg(test)]
use super::super::recovery::RecoveryStep;
use super::{
    PluginAccessGuard, SharedHostedPlugin, CONTROL_GATE_POLL, PLUGIN_ACCESS_CONTROL,
    PLUGIN_ACCESS_IDLE, PLUGIN_ACCESS_PROCESSING,
};
use crate::host::ui_thread::{UiThread, UiThreadError};
use daw_plugin_host::HostedPluginRuntime;
use std::sync::atomic::{fence, Ordering};
use std::sync::TryLockError;
use std::thread;
use std::time::{Duration, Instant};

impl<Runtime: HostedPluginRuntime> SharedHostedPlugin<Runtime> {
    pub fn with_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        self.with_control_locked(timeout, operation)
    }

    /// Run a control operation, but only if the control gate is free right now.
    ///
    /// [`with_control`](Self::with_control) waits twice: on the gate that
    /// serializes this instance's control operations, for up to
    /// [`CONTROL_GATE_DEADLINE`], and then on the RT seam under `timeout`. The
    /// gate is held for however long the operation holding it takes, and
    /// `open_gui` or `set_state` on a large preset is unbounded third-party code,
    /// so the first wait can run to that deadline. That is fine for a command
    /// answering one user action, and wrong for a caller serving every instance
    /// on a timer: the parameter drain answers flush requests on the
    /// same 16 ms tick that feeds every plugin's knobs to the renderer, so one
    /// instance mid-`open_gui` would freeze all of them.
    ///
    /// So this refuses instead of waiting, and leaves what to do about it to the
    /// caller, which is the one that knows whether coming back later is cheap.
    /// The bounded RT wait is kept: that one is the audio thread holding the seam
    /// for the length of a block, which is what `timeout` was sized for.
    pub fn try_with_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let _non_rt_control_guard = self.try_lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        self.with_control_locked(timeout, operation)
    }

    pub fn with_unload_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let _non_rt_control_guard = self.lock_non_rt_control()?;
        self.with_control_locked(timeout, operation)
    }

    /// Hold this instance's control gate for a visit of several steps, once the
    /// lifecycle allows public control. Waits for the gate as
    /// [`Self::with_control`] does.
    pub fn control_visit(&self) -> Result<ControlVisit<'_, Runtime>, PluginControlRefusal> {
        let gate = self.lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        Ok(ControlVisit {
            owner: self,
            _gate: gate,
        })
    }

    /// [`Self::control_visit`], refusing a busy gate rather than waiting for it,
    /// as [`Self::try_with_control`] does.
    pub fn try_control_visit(&self) -> Result<ControlVisit<'_, Runtime>, PluginControlRefusal> {
        let gate = self.try_lock_non_rt_control()?;
        self.ensure_active_lifecycle()?;
        Ok(ControlVisit {
            owner: self,
            _gate: gate,
        })
    }

    /// [`Self::control_visit`] for an instance on its way out, without asking
    /// the lifecycle, as [`Self::with_unload_control`] does.
    pub fn unload_control_visit(&self) -> Result<ControlVisit<'_, Runtime>, PluginControlRefusal> {
        let gate = self.lock_non_rt_control()?;
        Ok(ControlVisit {
            owner: self,
            _gate: gate,
        })
    }

    /// One call on `ui`'s thread under the control gate; see
    /// [`ControlVisit::on_ui_thread`].
    pub fn with_control_on_ui_thread<Ui, Produced>(
        &self,
        timeout: Duration,
        ui: &Ui,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.control_visit()?.on_ui_thread(ui, timeout, call)
    }

    /// [`Self::with_control_on_ui_thread`] through [`Self::try_control_visit`].
    pub fn try_with_control_on_ui_thread<Ui, Produced>(
        &self,
        timeout: Duration,
        ui: &Ui,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.try_control_visit()?.on_ui_thread(ui, timeout, call)
    }

    /// [`Self::with_control_on_ui_thread`] through [`Self::unload_control_visit`].
    pub fn with_unload_control_on_ui_thread<Ui, Produced>(
        &self,
        timeout: Duration,
        ui: &Ui,
        call: impl FnOnce(&mut Runtime) -> Produced + Send + 'static,
    ) -> Result<Produced, PluginControlError<UiThreadError>>
    where
        Ui: UiThread + ?Sized,
        Runtime: 'static,
        Produced: Send + 'static,
    {
        self.unload_control_visit()?.on_ui_thread(ui, timeout, call)
    }

    /// Take the gate that serializes this instance's non-RT control operations.
    ///
    /// The whole acquisition runs under the async-worker hand-off: uncontended —
    /// the ordinary case — it is one `try_lock`, and contended it polls until the
    /// holder lets go or the gate deadline passes. Only the acquisition is handed
    /// off — the guard comes back to the caller — which is sound because
    /// `block_in_place` runs its closure on the calling thread.
    ///
    /// A holder still inside the plugin at the deadline is treated as
    /// unresponsive: the instance stops processing, and while that holder keeps
    /// the gate every later control call refuses at once instead of queueing
    /// behind it. The holder is not interrupted — nothing can stop a vendor call
    /// from outside — so the instance stays allocated for as long as that call
    /// holds its reference; see [`Self::mark_unresponsive`]. A call that was
    /// only slow lets go of the gate eventually, and letting go withdraws the
    /// verdict ([`ControlGateGuard`]), so the instance processes again even if
    /// no further control call ever comes.
    pub(super) fn lock_non_rt_control(
        &self,
    ) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        self.lock_non_rt_control_unless(&|| false)
    }

    /// [`Self::lock_non_rt_control`], leaving the wait with `GateBusy` once
    /// `abandoned` is true: the gate was busy when this waiter left, which is
    /// no verdict on its holder.
    pub(in crate::host::native_bridge) fn lock_non_rt_control_unless(
        &self,
        abandoned: &dyn Fn() -> bool,
    ) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        without_stalling_async_worker(|| {
            let deadline = Instant::now() + self.control_gate_deadline;
            let _waiting = GateWaiter::register(&self.control_gate_waiters);
            loop {
                if let Some(guard) = self.try_take_gate() {
                    return Ok(guard);
                }

                // The gate is still held by the call some waiter already gave
                // up on: waiting out a deadline of its own would only add a
                // hang the verdict settled.
                self.refuse_if_unresponsive()?;

                if abandoned() {
                    return Err(PluginControlRefusal::GateBusy {
                        plugin: self.name.clone(),
                    });
                }

                if Instant::now() >= deadline {
                    return self.give_up_on_gate();
                }

                thread::sleep(CONTROL_GATE_POLL);
            }
        })
    }

    /// The deadline has passed: one last look at the gate, then the verdict.
    ///
    /// The holder may let go between the verdict and this waiter's refusal, and
    /// a holder that let go before the verdict was recorded had nothing to
    /// withdraw. So the gate is tried once more after marking, across a SeqCst
    /// fence matched by the one in [`ControlGateGuard`]'s release: either that
    /// release sees the verdict and withdraws it, or this try sees the gate
    /// free and takes it, withdrawing the verdict on the way.
    pub(in crate::host::native_bridge) fn give_up_on_gate(
        &self,
    ) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        if let Some(guard) = self.try_take_gate() {
            return Ok(guard);
        }
        self.mark_unresponsive();
        fence(Ordering::SeqCst);
        if let Some(guard) = self.try_take_gate() {
            return Ok(guard);
        }
        Err(self.unresponsive_refusal())
    }

    pub(in crate::host::native_bridge) fn refuse_if_unresponsive(
        &self,
    ) -> Result<(), PluginControlRefusal> {
        if self.lifecycle.is_unresponsive() {
            return Err(self.unresponsive_refusal());
        }
        Ok(())
    }

    /// The refusal every control call on an unresponsive instance answers.
    pub(in crate::host::native_bridge) fn unresponsive_refusal(&self) -> PluginControlRefusal {
        PluginControlRefusal::Unresponsive {
            plugin: self.name.clone(),
        }
    }

    /// Take the control gate if it is free right now, withdrawing an
    /// unresponsive verdict on the way.
    ///
    /// A free gate is the proof the verdict was waiting for: the call that held
    /// it past the deadline has returned, so the plugin answers again.
    ///
    /// A poisoned gate is taken rather than refused — the panic that poisoned
    /// it happened inside some earlier operation's body, the gate itself is
    /// free, and refusing forever would both silence this instance for the life
    /// of the process and have a caller that retries spin on every tick.
    pub(in crate::host::native_bridge) fn try_take_gate(
        &self,
    ) -> Option<ControlGateGuard<'_, Runtime>> {
        let guard = match self.non_rt_control_lock.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => return None,
        };
        self.recover_if_unresponsive();
        Some(ControlGateGuard {
            gate: Some(guard),
            owner: self,
        })
    }

    /// Withdraw the verdict, then restart an instance whose lifecycle is
    /// still active; an unloading or retired one must not start again.
    ///
    /// The verdict goes first so a racing [`Self::cancel_unload`], which
    /// reactivates first and restarts unless unresponsive, cannot lose the
    /// restart: each writes one flag before reading the other. The cost is
    /// that the audio thread may meet a processable instance still asked to
    /// stop for a block, which only delays its start by that block.
    ///
    /// The restart re-reads the lifecycle after requesting the start
    /// ([`Self::restart_if_active`]), so a racing [`Self::begin_unload`] that
    /// lands between the first read and the start cannot leave the unloading
    /// instance asked to process.
    pub(in crate::host::native_bridge) fn recover_if_unresponsive(&self) {
        if self.lifecycle.clear_unresponsive() {
            #[cfg(test)]
            self.reach_recovery_step(RecoveryStep::VerdictWithdrawn);
            self.restart_if_active();
        }
    }

    /// Request the start, then re-read the lifecycle across a SeqCst fence and
    /// withdraw the start if it is no longer active.
    ///
    /// Each side of the race writes before it reads the other's flag:
    /// [`Self::begin_unload`] closes the lifecycle, fences, and withdraws, so
    /// a start this re-read finds still active precedes that withdrawal. A
    /// withdrawal made here is fenced before the next read, so a
    /// [`Self::cancel_unload`] landing after it is either read here and
    /// started again, or starts after the withdrawal itself.
    pub(in crate::host::native_bridge) fn restart_if_active(&self) {
        while self.lifecycle.is_active() {
            #[cfg(test)]
            self.reach_recovery_step(RecoveryStep::LifecycleReadActive);
            self.processing.request_start();
            fence(Ordering::SeqCst);
            #[cfg(test)]
            self.reach_recovery_step(RecoveryStep::StartRequested);
            if self.lifecycle.is_active() {
                return;
            }
            self.processing.request_stop();
            fence(Ordering::SeqCst);
        }
    }

    /// Record that this instance's control gate outlived its deadline.
    ///
    /// The verdict withdraws the intent to process, so the audio thread — which
    /// already skips the instance while the late call holds the RT seam — leaves
    /// the processing state on its own thread once that call returns, and
    /// processes the instance again only once that gate is let go and the
    /// verdict withdrawn.
    ///
    /// The intent to process is withdrawn before the verdict is recorded: a
    /// recovery that clears this verdict restarts after it, so a stop landing
    /// later can only be one whose verdict that recovery has not seen, and the
    /// caller's retry of the gate ([`Self::give_up_on_gate`]) withdraws it.
    ///
    /// Nothing here frees anything, and nothing may: the late call may still be
    /// executing inside the plugin's code. An unload of an unresponsive instance
    /// detaches it from the scheduler and the instance map as any unload does,
    /// then hands its runtime to the retirement vec, whose sweep frees only a
    /// runtime nothing else references (`take_released_retired_runtimes`). The
    /// late call reached this owner through an `Arc` clone of its own, so the
    /// runtime — wrapper, plugin and library — stays allocated until that call
    /// returns, or for the rest of the process if it never does.
    pub(in crate::host::native_bridge) fn mark_unresponsive(&self) {
        self.processing.request_stop();
        if self.lifecycle.mark_unresponsive() {
            eprintln!(
                "[Plugin] '{}' held its control gate past {:?}; treating it as unresponsive",
                self.name, self.control_gate_deadline
            );
        }
    }

    /// Take the control gate without waiting for it.
    ///
    /// No async hand-off, because there is nothing to hand off: this never
    /// blocks. A held gate answers busy, or the unresponsive refusal when the
    /// holder is the call a waiter already gave up on.
    pub(in crate::host::native_bridge) fn try_lock_non_rt_control(
        &self,
    ) -> Result<ControlGateGuard<'_, Runtime>, PluginControlRefusal> {
        if let Some(guard) = self.try_take_gate() {
            return Ok(guard);
        }
        self.refuse_if_unresponsive()?;
        Err(PluginControlRefusal::GateBusy {
            plugin: self.name.clone(),
        })
    }

    pub(in crate::host::native_bridge) fn with_control_locked<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        // The whole body runs under the hand-off, not just the contended wait:
        // `operation` is third-party CLAP code of unbounded duration (`set_state`
        // on a large preset, `open_gui`), so the ordinary uncontended claim —
        // the seam is free unless the audio thread is inside a block for this
        // instance, so the first CAS normally takes it — would otherwise still
        // park the worker for the whole plugin call.
        without_stalling_async_worker(|| {
            if let Some(_guard) = self.try_claim_control() {
                // SAFETY: `_guard` holds the control side of the access seam
                // until this return, so neither the audio thread nor another
                // control visit can be inside the wrapper.
                return operation(unsafe { &mut *self.wrapper.get() })
                    .map_err(PluginControlError::Operation);
            }

            self.spin_for_control(timeout, operation)
        })
    }

    /// Take the control side of the RT/control access seam, or `None` when the
    /// audio thread holds it. Never waits.
    ///
    /// Crate-visible because the sibling control paths (the latency watcher's
    /// busy-instance test) hold the same seam a command operation would.
    pub(crate) fn try_claim_control(&self) -> Option<PluginAccessGuard<'_>> {
        self.access_state
            .compare_exchange(
                PLUGIN_ACCESS_IDLE,
                PLUGIN_ACCESS_CONTROL,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .is_ok()
            .then(|| PluginAccessGuard {
                access_state: &self.access_state,
            })
    }

    /// Poll for the control side of the access seam until `timeout`, then run
    /// `operation` under it.
    ///
    /// Stays a blocking spin on purpose. The audio thread releases the seam at
    /// the end of a block, so the wait is normally one poll and the deadline is
    /// there for a plugin whose block never completes; and `operation` reaching
    /// CLAP entry points from the caller's own thread is what the GUI and state
    /// call sites depend on. `with_control_locked` owns the async-worker
    /// hand-off so this stays a plain wait.
    pub(in crate::host::native_bridge) fn spin_for_control<ResultValue, OperationError>(
        &self,
        timeout: Duration,
        operation: impl FnOnce(&mut Runtime) -> Result<ResultValue, OperationError>,
    ) -> Result<ResultValue, PluginControlError<OperationError>> {
        let deadline = Instant::now() + timeout;

        loop {
            if let Some(_guard) = self.try_claim_control() {
                // SAFETY: `_guard` holds the control side of the access seam
                // until this return, so neither the audio thread nor another
                // control visit can be inside the wrapper.
                return operation(unsafe { &mut *self.wrapper.get() })
                    .map_err(PluginControlError::Operation);
            }

            if Instant::now() >= deadline {
                return Err(PluginControlError::Refused(
                    PluginControlRefusal::TimedOut {
                        plugin: self.name.clone(),
                    },
                ));
            }

            thread::sleep(Duration::from_millis(2));
        }
    }

    /// One non-blocking try at the control side of the access seam, for a call
    /// that has landed on the UI thread: run `call` under it, or hand `call`
    /// back unrun when the audio thread holds it. Never waits.
    pub(in crate::host::native_bridge) fn try_run_landed<Produced, Call>(
        &self,
        call: Call,
    ) -> Landed<Produced, Call>
    where
        Call: FnOnce(&mut Runtime) -> Produced,
    {
        let Some(_guard) = self.try_claim_control() else {
            return Landed::SeamBusy(call);
        };
        // SAFETY: `_guard` holds the control side of the access seam until this
        // return, so neither the audio thread nor another control visit can be
        // inside the wrapper.
        Landed::Ran(call(unsafe { &mut *self.wrapper.get() }))
    }

    pub(in crate::host::native_bridge) fn with_process<ResultValue>(
        &self,
        operation: impl FnOnce(&mut Runtime, &PendingParameterQueue) -> ResultValue,
    ) -> Option<ResultValue> {
        if !self.lifecycle.allows_process() {
            // An unloading or unresponsive instance is still wired into the
            // scheduler, so blocks keep arriving for it. It must not be processed, but this is the
            // audio thread, and leaving the CLAP processing state is the audio
            // thread's job — so spend the visit on that and nothing else.
            self.leave_processing_state_on_audio_thread();
            return None;
        }

        if !self.activated {
            return None;
        }

        if self
            .access_state
            .compare_exchange(
                PLUGIN_ACCESS_IDLE,
                PLUGIN_ACCESS_PROCESSING,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .is_err()
        {
            return None;
        }

        let _guard = PluginAccessGuard {
            access_state: &self.access_state,
        };
        Some(operation(
            // SAFETY: the compare-exchange above moved the seam from idle to
            // processing and `_guard` releases it only after `operation`
            // returns, so no control visit can be inside the wrapper.
            unsafe { &mut *self.wrapper.get() },
            &self.pending_parameters,
        ))
    }

    /// Perform a pending stop on the audio thread. Called from the RT path only.
    ///
    /// Never waits: if the control path currently owns the wrapper, the next
    /// block tries again. If no block ever comes, `ClapWrapper::drop` performs
    /// the stop itself and counts the deviation.
    pub(in crate::host::native_bridge) fn leave_processing_state_on_audio_thread(&self) {
        if !self.processing.has_pending_stop() {
            return;
        }

        if self
            .access_state
            .compare_exchange(
                PLUGIN_ACCESS_IDLE,
                PLUGIN_ACCESS_PROCESSING,
                Ordering::Acquire,
                Ordering::Relaxed,
            )
            .is_err()
        {
            return;
        }

        let _guard = PluginAccessGuard {
            access_state: &self.access_state,
        };
        // SAFETY: the compare-exchange above moved the seam from idle to
        // processing and `_guard` releases it only at the end of this scope,
        // so no control visit can be inside the wrapper.
        unsafe { &mut *self.wrapper.get() }.sync_processing_state();
    }
}
