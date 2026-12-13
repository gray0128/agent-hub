import ael
import ael.ref
import ael.impl

ael.Component("wire") {
    title = "Shared API contracts"
    statement = "Shared Go request, response, record, and exit-code types connect clients, node daemons, and the Hub server without coupling client binaries to SQLite."
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "Client and node binaries must remain zero-SQLite static executables." }
        ael.Forbid(ref.component("node")) { reason = "Protocol records cannot depend on daemon runtime state." }
        ael.Forbid(ref.component("executor")) { reason = "Wire contracts must stay independent of local process drivers." }
    ]
}
impl.Bind(ref.component("wire")) {
    owns = [impl.glob("internal/api/**")]
}

ael.Component("hub") {
    title = "Single-binary Hub control plane"
    statement = "The Hub server persists 6-table SQLite WAL state, arbitrates run leases, streams WebSocket frames, and serves the embedded management UI."
    uses = [
        ael.Use(ref.component("wire")) { purpose = "Decode and serialize shared API and WebSocket payloads." }
    ]
    forbids = [
        ael.Forbid(ref.component("cli")) { reason = "The Hub control plane must not import CLI command dispatch." }
        ael.Forbid(ref.component("node")) { reason = "The Hub server communicates with nodes strictly over HTTP and WebSocket." }
        ael.Forbid(ref.component("executor")) { reason = "The Hub server never spawns local coding agents directly." }
    ]
    implements = [ref.interface("node_frames")]
}
impl.Bind(ref.component("hub")) {
    owns = [impl.glob("cmd/ahub-hub/**"), impl.glob("internal/hub/**")]
}

ael.Component("cli") {
    title = "Command line interface"
    statement = "The ahub entrypoint parses global and subcommand flags, formats human or single-object JSON output, and dispatches client, skill, update, and node operations."
    uses = [
        ael.Use(ref.component("wire")) { purpose = "Submit authenticated HTTP requests and map run exit codes." }
        ael.Use(ref.component("settings")) { purpose = "Load credentials and local node configuration." }
        ael.Use(ref.component("executor")) { purpose = "Probe agent capabilities and manage Antigravity desktop sidecars." }
        ael.Use(ref.component("privacy")) { purpose = "Redact sensitive values before printing output or emitting native hook events." }
        ael.Use(ref.component("install")) { purpose = "Install OS services, embedded skills, and self-updates." }
        ael.Use(ref.component("node")) { purpose = "Run and reload the outbound node daemon." }
    ]
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "cmd/ahub and internal/cli must stay free of Hub server and SQLite dependencies." }
    ]
}
impl.Bind(ref.component("cli")) {
    owns = [impl.glob("cmd/ahub/**"), impl.glob("internal/cli/**")]
}

ael.Component("node") {
    title = "Node session daemon"
    statement = "The node daemon maintains an outbound WebSocket session to the Hub, claims eligible queued runs, and supervises local workspace concurrency across reconnects."
    uses = [
        ael.Use(ref.component("wire")) { purpose = "Claim runs, renew leases, and submit completion payloads over HTTP and WebSocket." }
        ael.Use(ref.component("executor")) { purpose = "Probe model catalogs and execute or abort claimed runs." }
        ael.Use(ref.component("settings")) { purpose = "Read workspace roots, agent definitions, and concurrency limits." }
        ael.Use(ref.component("privacy")) { purpose = "Redact run summaries, structured results, and remote URLs before reporting." }
    ]
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "Node daemons must never link the Hub SQLite store directly." }
    ]
    consumes = [ref.interface("node_frames")]
}
impl.Bind(ref.component("node")) {
    owns = [impl.glob("internal/daemon/**")]
}

ael.Component("executor") {
    title = "Agent execution drivers"
    statement = "CLI, ACP, and Antigravity desktop bridge drivers launch or attach to local coding agents inside sanitized environments and isolated OS process groups."
    uses = [
        ael.Use(ref.component("settings")) { purpose = "Resolve agent commands, protocols, and desktop paths." }
        ael.Use(ref.component("wire")) { purpose = "Emit typed run events and capability descriptors." }
        ael.Use(ref.component("privacy")) { purpose = "Sanitize desktop bridge diagnostics." }
    ]
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "Execution drivers run inside ahub and cannot depend on Hub storage." }
        ael.Forbid(ref.component("node")) { reason = "Drivers must not access the daemon session or node bearer credentials." }
    ]
}
impl.Bind(ref.component("executor")) {
    owns = [impl.glob("internal/runner/**"), impl.glob("internal/agydesktop/**")]
}

ael.Component("settings") {
    title = "Local configuration"
    statement = "Configuration routines load, validate, and atomically persist credentials and node settings across CLI and daemon invocations."
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "Client configuration has no dependency on Hub server internals." }
    ]
}
impl.Bind(ref.component("settings")) {
    owns = [impl.glob("internal/config/**")]
}

ael.Component("privacy") {
    title = "Credential and secret redaction"
    statement = "Shared filters mask bearer tokens, API keys, private keys, and secret fields across plain text and raw JSON."
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "Redaction is a leaf utility with zero runtime or storage dependencies." }
    ]
}
impl.Bind(ref.component("privacy")) {
    owns = [impl.glob("internal/redact/**")]
}

ael.Component("install") {
    title = "Service, skill, and binary installation"
    statement = "OS service templates, embedded skill assets, and self-update routines keep local ahub installations current across restarts."
    uses = [
        ael.Use(ref.component("settings")) { purpose = "Locate node configuration paths for service registration." }
        ael.Use(ref.component("node")) { purpose = "Coordinate service shim lifecycle and daemon reload signals." }
        ael.Use(ref.component("wire")) { purpose = "Fetch version manifests during self-update." }
    ]
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "Local installers belong to ahub and must not pull in Hub SQLite packages." }
    ]
}
impl.Bind(ref.component("install")) {
    owns = [impl.glob("internal/service/**"), impl.glob("internal/selfupdate/**"), impl.glob("skills/**")]
}

ael.Interface("node_frames") {
    title = "Node WebSocket session frames"
    statement = "Nodes authenticate over /ws/node, exchange node.hello and hub.welcome frames, stream run state and batched events, and receive hub.wake or hub.abort commands."
    mechanism = "wire"
    compatibility = "Keep frame field names synchronized between internal/hub/server.go and internal/daemon/daemon.go."
    delivery = "hub.wake accelerates dispatch; reconnecting nodes always run an immediate claim scan after node.hello."
}
impl.Bind(ref.interface("node_frames")) {
    code = [
        impl.symbol("Server::handleNodeWS", file="internal/hub/server.go")
        impl.symbol("Daemon::connectAndServeSession", file="internal/daemon/daemon.go")
    ]
    verified_by = [
        impl.symbol("TestServeClaimsImmediatelyAfterHello")
        impl.symbol("TestServeClaimsImmediatelyOnHubWake")
    ]
}

ael.State(ref.component("hub"), "lease") {
    title = "Run lease ownership"
    statement = "SQLite records active lease ownership and expiration timestamps so expired or superseded workers cannot overwrite terminal outcomes."
    form = "store"
    persistence = "disk"
    consistency = "Single-writer SQLite transactions arbitrate competing claims, heartbeats, cancellations, and completions."
    phases = ["queued", "leased", "terminal"]
    transitions = [
        ael.Transition {from = "queued", to = "leased", via = [ref.component("hub").operation("claim")]}
        ael.Transition {from = "leased", to = "terminal", via = [ref.component("hub").operation("complete"), ref.component("hub").operation("expire"), ref.component("hub").operation("cancel")]}
        ael.Transition {from = "queued", to = "terminal", via = [ref.component("hub").operation("cancel")]}
    ]
}

ael.Decision("no_replay") {
    title = "Fail expired leases without automatic replay"
    statement = "The Hub reaper transitions expired active runs directly to failed with NODE_LEASE_EXPIRED instead of returning them to queued."
    rationale = "A disconnected node may have already mutated the target workspace before losing connectivity."
    rejected_alternatives = {"automatic_requeue" = "Replaying non-idempotent coding edits corrupts worktrees."}
    governs = [ref.component("hub").operation("expire")]
}

ael.State(ref.component("node"), "slots") {
    title = "Local workspace and concurrency slots"
    statement = "The daemon guards active workdirs and run cancellation handles under one mutex during admission and cleanup."
    form = "pool"
    concurrency = "mutex"
}

ael.Config(ref.component("settings"), "max_concurrency") {
    title = "Node concurrency limit"
    statement = "Node configuration normalizes non-positive concurrency to 4 and caps parallel runs per node at 16."
    default = "4"
}
impl.Bind(ref.component("settings").config("max_concurrency")) {
    code = [impl.symbol("normalizeNodeConfig")]
}

ael.State(ref.component("executor"), "process_group") {
    title = "Isolated child process group"
    statement = "Managed child commands launch in an isolated Unix process group or Windows Job Object so cancellation terminates every descendant process."
    form = "model"
    persistence = "kernel"
}

ael.Invariant("terminal") {
    title = "Immutable terminal runs"
    statement = "Runs in done, failed, or cancelled reject late completions and state writes with HTTP 409 INVALID_STATE_TRANSITION."
    scope = [ref.component("hub")]
    category = "safety"
}
impl.Bind(ref.invariant("terminal")) {
    verified_by = [impl.symbol("TestInvariant_I1_TerminalImmutability")]
}

ael.Invariant("no_replay") {
    title = "Expired leases never requeue"
    statement = "Active runs past lease_expires_at become failed with NODE_LEASE_EXPIRED and clear lease ownership."
    scope = [ref.component("hub")]
    category = "safety"
}
impl.Bind(ref.invariant("no_replay")) {
    verified_by = [impl.symbol("TestInvariant_I2_ExpiredLeaseFailsNoReplay")]
}

ael.Invariant("exclusive") {
    title = "Per-workdir mutex and concurrency cap"
    statement = "Claim transactions enforce single active ownership per (node_id, workdir) while respecting the node max_concurrency ceiling."
    scope = [ref.component("hub"), ref.component("node")]
    category = "safety"
}
impl.Bind(ref.invariant("exclusive")) {
    verified_by = [impl.symbol("TestInvariant_I3_WorkdirMutexAndConcurrency")]
}

ael.Invariant("reconnect_scan") {
    title = "Zero-starvation reconnect scan"
    statement = "Completing node.hello immediately triggers a claim scan so runs queued while offline are picked up without waiting for a new wake frame."
    scope = [ref.component("node"), ref.component("hub")]
    category = "liveness"
}
impl.Bind(ref.invariant("reconnect_scan")) {
    verified_by = [
        impl.symbol("TestServeClaimsImmediatelyAfterHello")
        impl.symbol("TestEndToEnd_RealDaemonDisconnectAndCancel")
    ]
}

ael.Invariant("descendants") {
    title = "Process-group cancellation"
    statement = "Cancelling an active run delivers hub.abort, kills the entire child process group including grandchildren, and releases the workdir slot."
    scope = [ref.component("executor"), ref.component("node"), ref.component("hub")]
    category = "safety"
}
impl.Bind(ref.invariant("descendants")) {
    verified_by = [
        impl.symbol("TestStartManagedProcessKillsGrandchildProcessGroup")
        impl.symbol("TestEndToEnd_RealDaemonDisconnectAndCancel")
    ]
}

ael.Invariant("clean_env") {
    title = "Credential isolation and hashed API keys"
    statement = "API keys persist only as SHA-256 digests in SQLite, and child agent environments strip AHUB_TOKEN and unlisted parent secrets via an explicit allowlist."
    scope = [ref.component("hub"), ref.component("executor")]
    category = "security"
}
impl.Bind(ref.invariant("clean_env")) {
    verified_by = [
        impl.symbol("TestBuildSanitizedEnvStripsSecretsAndInjectsLineage")
        impl.symbol("TestProcessBoundaries")
        impl.symbol("TestEndToEnd_RealDaemonDisconnectAndCancel")
    ]
}

ael.Operation(ref.component("hub"), "authenticate") {
    title = "Authenticate hashed bearer tokens"
    statement = "The Hub hashes incoming bearer tokens with SHA-256 and resolves active principals and scope bindings before executing protected handlers."
    effects = ["io"]
    preserves = [ref.invariant("clean_env")]
    errors = {
        "UNAUTHORIZED" = "Token is missing, unknown, or revoked."
        "FORBIDDEN_SCOPE" = "Principal scope or node binding denies the endpoint."
    }
}
impl.Bind(ref.component("hub").operation("authenticate")) {
    code = [
        impl.symbol("HashToken")
        impl.symbol("Store::CreateAPIKey", file="internal/hub/store.go")
        impl.symbol("Store::AuthenticateToken", file="internal/hub/store.go")
    ]
    verified_by = [impl.symbol("TestAuthAndK0ContractParity")]
}

ael.Operation(ref.component("hub"), "claim") {
    title = "Claim queued runs in one transaction"
    statement = "Store::ClaimRunsForNode atomically assigns eligible queued runs to a node while enforcing busy workdir exclusion and max_concurrency."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    preserves = [ref.invariant("exclusive")]
    post = ["Only rows transitioned to claimed with the caller lease owner are returned."]
}
impl.Bind(ref.component("hub").operation("claim")) {
    code = [impl.symbol("Store::ClaimRunsForNode", file="internal/hub/store.go")]
    verified_by = [impl.symbol("TestInvariant_I3_WorkdirMutexAndConcurrency")]
}

ael.Operation(ref.component("hub"), "complete") {
    title = "Commit terminal run outcome"
    statement = "Store::CompleteRun validates node identity, non-terminal status, and active lease ownership before recording done, failed, or cancelled output."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    preserves = [ref.invariant("terminal")]
    errors = {
        "INVALID_STATE_TRANSITION" = "Run is already terminal or lease ownership moved (HTTP 409)."
        "FORBIDDEN_SCOPE" = "Run belongs to another node."
    }
}
impl.Bind(ref.component("hub").operation("complete")) {
    code = [impl.symbol("Store::CompleteRun", file="internal/hub/store.go")]
    verified_by = [impl.symbol("TestInvariant_I1_TerminalImmutability")]
}

ael.Operation(ref.component("hub"), "expire") {
    title = "Reap expired run leases"
    statement = "Store::ReapExpiredLeases marks active runs whose lease_expires_at has elapsed as failed with NODE_LEASE_EXPIRED."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    preserves = [ref.invariant("no_replay")]
    post = ["Expired runs leave active states without re-entering queued."]
}
impl.Bind(ref.component("hub").operation("expire")) {
    code = [impl.symbol("Store::ReapExpiredLeases", file="internal/hub/store.go")]
    verified_by = [impl.symbol("TestInvariant_I2_ExpiredLeaseFailsNoReplay")]
}

ael.Operation(ref.component("hub"), "cancel") {
    title = "Cancel queued or active runs"
    statement = "Cancelling a run marks non-terminal state cancelled in SQLite and dispatches hub.abort to any connected node session."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    preserves = [ref.invariant("terminal"), ref.invariant("descendants")]
}
impl.Bind(ref.component("hub").operation("cancel")) {
    code = [
        impl.symbol("Store::CancelRun", file="internal/hub/store.go")
        impl.symbol("Broker::AbortRun", file="internal/hub/broker.go")
    ]
    verified_by = [impl.symbol("TestEndToEnd_RealDaemonDisconnectAndCancel")]
}

ael.Operation(ref.component("node"), "connect") {
    title = "Handshake and immediate claim scan"
    statement = "After sending node.hello over /ws/node, the daemon immediately triggers a claim scan before awaiting subsequent hub.wake notifications."
    effects = ["io"]
    interface = ref.interface("node_frames")
    preserves = [ref.invariant("reconnect_scan")]
    errors = {"disconnect" = "Back off, reconnect, and rescan immediately after hello."}
}
impl.Bind(ref.component("node").operation("connect")) {
    code = [impl.symbol("Daemon::connectAndServeSession", file="internal/daemon/daemon.go")]
    verified_by = [impl.symbol("TestServeClaimsImmediatelyAfterHello")]
}

ael.Operation(ref.component("node"), "admit") {
    title = "Reserve local workspace slots"
    statement = "The daemon serializes claim scans and reserves free local workdirs under its slot mutex before launching execution goroutines."
    effects = ["io"]
    writes = [ref.component("node").state("slots")]
    preserves = [ref.invariant("exclusive")]
}
impl.Bind(ref.component("node").operation("admit")) {
    code = [
        impl.symbol("Daemon::claimAndSpawn", file="internal/daemon/daemon.go")
        impl.symbol("Daemon::trySpawnRun", file="internal/daemon/daemon.go")
    ]
    verified_by = [impl.symbol("TestEndToEnd_RealDaemonDisconnectAndCancel")]
}

ael.Operation(ref.component("node"), "finish") {
    title = "Submit redacted completion with bounded retry"
    statement = "The daemon redacts run output and retries transient CompleteRun failures without re-executing the local agent."
    effects = ["io"]
    errors = {
        "permanent" = "Stop retrying on HTTP 4xx such as 409 INVALID_STATE_TRANSITION."
        "exhausted" = "Log and leave abandoned lease cleanup to the Hub reaper."
    }
}
impl.Bind(ref.component("node").operation("finish")) {
    code = [impl.symbol("Daemon::finishRun", file="internal/daemon/daemon.go")]
    verified_by = [impl.symbol("TestFinishRunRetriesTransientErrors")]
}

ael.Operation(ref.component("executor"), "environment") {
    title = "Filter child environment via allowlist"
    statement = "BuildBaseSanitizedEnv and BuildSanitizedEnv strip parent secrets including AHUB_TOKEN before injecting explicit run lineage variables."
    effects = ael.EffectSpec {has = ["allocates"], forbids = ["io", "blocking"]}
    preserves = [ref.invariant("clean_env")]
}
impl.Bind(ref.component("executor").operation("environment")) {
    code = [impl.symbol("BuildBaseSanitizedEnv"), impl.symbol("BuildSanitizedEnv")]
    verified_by = [impl.symbol("TestBuildSanitizedEnvStripsSecretsAndInjectsLineage")]
}

ael.Operation(ref.component("executor"), "stop") {
    title = "Terminate isolated child process groups"
    statement = "POSIX drivers start commands with Setpgid and kill -pgid after grace expiry so child and grandchild processes terminate together."
    effects = ["io"]
    writes = [ref.component("executor").state("process_group")]
    preserves = [ref.invariant("descendants")]
}
impl.Bind(ref.component("executor").operation("stop")) {
    code = [
        impl.symbol("startManagedProcess", file="internal/runner/procgroup_posix.go")
        impl.symbol("killProcessGroup", file="internal/runner/procgroup_posix.go")
    ]
    verified_by = [impl.symbol("TestStartManagedProcessKillsGrandchildProcessGroup")]
}

ael.Flow("disconnect") {
    title = "Recover from node disconnect without starvation or replay"
    statement = "Abandoned active leases fail via the Hub reaper while queued work dispatches immediately when the node reconnects."
    mode = "recovery"
    trigger = "Node WebSocket session drops"
    recovers = [ref.component("hub").state("lease")]
    steps = [
        "Active runs whose lease expires without heartbeat transition to failed (NODE_LEASE_EXPIRED)."
        ref.component("hub").operation("expire")
        "When the node reconnects and sends node.hello, it scans and claims queued runs immediately."
        ref.component("node").operation("connect")
        ref.component("hub").operation("claim")
    ]
}
impl.Bind(ref.flow("disconnect")) {
    verified_by = [
        impl.symbol("TestInvariant_I2_ExpiredLeaseFailsNoReplay")
        impl.symbol("TestEndToEnd_RealDaemonDisconnectAndCancel")
    ]
}

ael.Invariant("workspace_dispatch") {
    title = "Resolve workspace identity before queueing"
    statement = "CreateRun maps short keys to one target-node path before persisting the thread and run, rejects absent or ambiguous keys, and preserves directory exclusion across aliases. Nodes reject unusable directories before invoking a driver."
    scope = [ref.component("hub"), ref.component("node")]
    category = "safety"
}
impl.Bind(ref.invariant("workspace_dispatch")) {
    verified_by = [
        impl.symbol("TestWorkspaceDispatch")
        impl.symbol("TestTargetNodeWorkspace")
        impl.symbol("TestWorkspaceExecution")
    ]
}
ael.Operation(ref.component("hub"), "resolve_workspace") {
    title = "Select target directory"
    statement = "Resolve project keys from the target node catalog while accepting explicit absolute paths in the target OS syntax."
    effects = ["allocates"]
    preserves = [ref.invariant("workspace_dispatch"), ref.invariant("exclusive")]
    errors = {
        "WORKDIR_NOT_FOUND" = "Unknown project key (HTTP 400)."
        "WORKDIR_AMBIGUOUS" = "Multiple matches with candidate paths (HTTP 400)."
    }
}
impl.Bind(ref.component("hub").operation("resolve_workspace")) {
    code = [impl.symbol("resolveWorkspace", file="internal/hub/store.go")]
    verified_by = [impl.symbol("TestWorkspaceDispatch")]
}

ael.Operation(ref.component("node"), "check_directory") {
    title = "Check the local directory before driver execution"
    statement = "The daemon distinguishes missing, invalid or inaccessible working directories from failures to start an agent."
    effects = ["io"]
    preserves = [ref.invariant("workspace_dispatch")]
}
impl.Bind(ref.component("node").operation("check_directory")) {
    code = [impl.symbol("checkRunDirectory", file="internal/daemon/daemon.go")]
    verified_by = [impl.symbol("TestWorkspaceExecution")]
}
