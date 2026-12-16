# Strict AEL checks schema, references, ownership, resolved imports, and lock
# drift. A code symbol lock records its signature, not its body. Strict drift
# checks can flag changes inside a preserving span even after re-locking, but
# can miss changes outside that span. A table-test binding locks the whole file,
# not the presence of the title in its purpose. Any edit to that file can change
# its hash. A plain test symbol binding locks that test's body. A drift
# diagnostic does not establish a behavior change: review the
# affected invariant and leave spec or lock changes to maintainer approval.
# AEL does not run Vitest or prove daemon behavior. The existing Vitest jobs
# check behavior when run. The daemon process smoke job skips a change that
# touches only this spec and its separate AEL workflow, under its existing path
# filter.

import ael
import ael.ref as ref
import ael.impl as impl


_supervisor_file = "packages/coding-agent/src/modes/daemon/daemon-supervisor.ts"
_socket_file = "packages/coding-agent/src/modes/daemon/daemon-socket.ts"
_monitor_tests = "packages/coding-agent/test/daemon-supervisor-monitor.test.ts"
_process_tests = "packages/coding-agent/test/daemon-supervisor-process.test.ts"
_environment_tests = "packages/coding-agent/test/daemon-supervisor-environment.test.ts"
_socket_tests = "packages/coding-agent/test/daemon-socket.test.ts"

_socket = ref.component("daemon_socket")
_supervisor = ref.component("daemon_supervisor")

socket = ael.Component("daemon_socket") {
    title = "Daemon socket helper"
    statement = "The socket helper manages socket paths and leases independently of daemon lifecycle orchestration."
    forbids = [
        ael.Forbid(_supervisor) {
            reason = "The supervisor uses the socket helper. A reverse dependency would couple socket handling to lifecycle orchestration."
        },
    ]
}

supervisor = ael.Component("daemon_supervisor") {
    title = "Daemon supervisor"
    statement = "The supervisor owns daemon startup and shutdown and manages its resident workers."
    uses = [_socket]
}

_socket_ownership = impl.Bind(_socket) {
    owns = [impl.glob(_socket_file)]
}

_supervisor_ownership = impl.Bind(_supervisor) {
    owns = [impl.glob(_supervisor_file)]
}

_start = _supervisor.operation("start")
_shutdown = _supervisor.operation("shutdown")
_stop_worker = _supervisor.operation("stop_worker")
_cleanup_socket = _socket.operation("cleanup_socket")

sigterm_preserve_stop = ael.Invariant("sigterm_preserve_stop") {
    title = "SIGTERM preserve stop"
    statement = "For an owned SIGTERM preserve stop, the supervisor sets stop markers and tries to persist them before stopping workers."
    description = "A worker rechecks for a matching durable SIGTERM record under the replacement lock and exits without launching a replacement if it finds one. If shutdown reaches its final exit with SIGTERM recorded, it exits 143. A later SIGINT or SIGHUP during a stalled shutdown can exit first (130 or 129). If both persistence attempts and the stop fail, the worker can remain alive. A late SIGTERM cannot undo a committed handoff."
    scope = [_shutdown]
}

startup_shutdown_fence = ael.Invariant("startup_shutdown_fence") {
    title = "Startup shutdown fence"
    statement = "Once shutdown is requested, startup guards block further progression at their checkpoints and prevent readiness."
    description = "The guards do not cancel every in-flight async step. The early socket lease wait runs before the supervisor registers signal handlers."
    scope = [_start]
}

cleanup_ownership = ael.Invariant("cleanup_ownership") {
    title = "Destructive cleanup ownership"
    statement = "Destructive worker and filesystem cleanup requires current ownership of the worker or resource the supervisor acts on."
    description = "The startup shutdown path checks supervisor ownership and the socket lease. Worker stop checks process identity before signalling and rechecks the worker generation before removing its files. Socket unlink checks the lease and inode as applicable. The lease-loss exit skips worker fate."
    scope = [_shutdown, _stop_worker, _cleanup_socket]
}

aborted_stop_rollback = ael.Invariant("aborted_stop_rollback") {
    title = "Aborted stop rollback"
    statement = "An aborted ordinary worker stop rolls back the failed stop record and releases its in-flight stop fence."
    description = "A committed stop awaiting finalization can retain its fence. SIGTERM preserve stop is not the ordinary stop path."
    scope = [_stop_worker]
}

signal_handoff_command_archive = ael.Invariant("signal_handoff_command_archive") {
    title = "Signal handoff and command archive"
    statement = "On the normal handled path, SIGINT and supported SIGHUP hand off workers for adoption or recovery without signalling them."
    description = "SIGINT exits 130 and SIGHUP exits 129 where supported. During shutdown another SIGINT or SIGHUP can exit immediately before handoff finishes. A cleanup error caught by runShutdown sets exit code 1 instead. The reachable prime-agent shutdown path requests archive instead of handoff. Forced handling of an unresponsive daemon does not guarantee graceful archive."
    scope = [_shutdown, _stop_worker]
}

start = ael.Operation(_supervisor, "start") {
    title = "Start the supervisor"
    statement = "The supervisor guards startup checkpoints and publishes readiness only after it passes the final serving check."
    preserves = [ref.invariant("startup_shutdown_fence")]
}

shutdown = ael.Operation(_supervisor, "shutdown") {
    title = "Shut down the supervisor"
    statement = "Signal handlers and command dispatch select the shutdown path, and the supervisor commits worker fate and exits."
    preserves = [
        ref.invariant("sigterm_preserve_stop"),
        ref.invariant("cleanup_ownership"),
        ref.invariant("signal_handoff_command_archive"),
    ]
}

stop_worker = ael.Operation(_supervisor, "stop_worker") {
    title = "Stop a worker"
    statement = "The supervisor tracks the stop, writes or rolls back the stop record, and checks worker identity before destructive cleanup."
    preserves = [
        ref.invariant("cleanup_ownership"),
        ref.invariant("aborted_stop_rollback"),
        ref.invariant("signal_handoff_command_archive"),
    ]
}

cleanup_socket = ael.Operation(_socket, "cleanup_socket") {
    title = "Clean up the socket"
    statement = "The socket helper checks the applicable lease and socket identity before unlinking the Unix socket."
    preserves = [ref.invariant("cleanup_ownership")]
}

_start_code = impl.Bind(_start) {
    code = [
        impl.symbol("DaemonSupervisor::start", _supervisor_file),
        impl.symbol("DaemonSupervisor::assertSupervisorServing", _supervisor_file),
    ]
}

_shutdown_code = impl.Bind(_shutdown) {
    code = [
        impl.symbol("DaemonSupervisor::registerSignalHandlers", _supervisor_file),
        impl.symbol("DaemonSupervisor::handleCommand", _supervisor_file),
        impl.symbol("DaemonSupervisor::commitWorkerFate", _supervisor_file),
        impl.symbol("DaemonSupervisor::stopWorkersForSigterm", _supervisor_file),
        impl.symbol("DaemonSupervisor::runShutdown", _supervisor_file),
    ]
}

_stop_worker_code = impl.Bind(_stop_worker) {
    code = [
        impl.symbol("DaemonSupervisor::stopWorker", _supervisor_file),
        impl.symbol("DaemonSupervisor::stopWorkerUntracked", _supervisor_file),
        impl.symbol("DaemonSupervisor::persistWorkerStopTombstone", _supervisor_file),
    ]
}

_cleanup_socket_code = impl.Bind(_cleanup_socket) {
    code = [
        impl.symbol("cleanupDaemonSocketPath", _socket_file),
    ]
}

_sigterm_preserve_stop_tests = impl.Bind(ref.invariant("sigterm_preserve_stop")) {
    verified_by = [
        impl.symbol("daemon_worker_supervisor_monitoring::persists_a_sigterm_tombstone_when_joining_a_stop_after_a_failed_write", _monitor_tests),
        impl.symbol("daemon_worker_supervisor_monitoring::stops_the_worker_even_when_both_sigterm_tombstone_writes_fail", _monitor_tests),
        impl.symbol("daemon_worker_supervisor_monitoring::exits_without_launching_when_a_sigterm_stop_record_arrives_under_the_replacement_lock", _monitor_tests),
        impl.file(_process_tests, "selects the next daemon's startup config after %s"),
        impl.file(_environment_tests, "exits immediately on repeated %s during a stalled shutdown, while SIGTERM joins"),
    ]
}

_startup_shutdown_fence_tests = impl.Bind(ref.invariant("startup_shutdown_fence")) {
    verified_by = [
        impl.file(_environment_tests, "cancels a held export on %s"),
        impl.file(_environment_tests, "does not finish startup after SIGTERM with %s"),
    ]
}

_cleanup_ownership_tests = impl.Bind(ref.invariant("cleanup_ownership")) {
    verified_by = [
        impl.symbol("does_not_intercept_sigterm_or_touch_a_rival_owner_s_workers_if_startup_fails_before_socket_preparation", _environment_tests),
        impl.symbol("daemon_worker_supervisor_monitoring::treats_a_recycled_pid_as_gone_instead_of_killing_its_new_owner", _monitor_tests),
        impl.symbol("defaultdaemonsocketpath::does_not_unlink_a_replacement_daemon_s_socket_during_delayed_cleanup", _socket_tests),
    ]
}

_aborted_stop_rollback_tests = impl.Bind(ref.invariant("aborted_stop_rollback")) {
    verified_by = [
        impl.file(_monitor_tests, "restores a worker when its stop write fails (remove descriptor: %s)"),
    ]
}

_signal_handoff_command_archive_tests = impl.Bind(ref.invariant("signal_handoff_command_archive")) {
    verified_by = [
        impl.file(_process_tests, "releases an adopted client-owned worker when disposal races supervisor replacement after %s"),
        impl.file(_process_tests, "stops resident sessions and applies the schedule policy for %s"),
    ]
}
