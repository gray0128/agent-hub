import ael
import ael.ref
import ael.impl

ael.Component("wire") {
    title = "Shared wire contracts"
    statement = "Shared types define task identities and message payloads for independently deployed clients and the Worker."
    forbids = [
        ael.Forbid(ref.component("hub")) { reason = "Clients must share the protocol without bundling the Cloudflare runtime." }
        ael.Forbid(ref.component("console")) { reason = "Node and bot consumers cannot require a browser to load message types." }
        ael.Forbid(ref.component("chat")) { reason = "The task center must remain usable without Discord." }
    ]
}
impl.Bind(ref.component("wire")) {
    owns = [impl.glob("packages/contracts/**")]
}

ael.Component("hub") {
    title = "Cloud control plane"
    statement = "The Worker coordinates durable task state in D1 and routes live messages through Durable Objects."
    uses = [
        ael.Use(ref.component("wire")) { purpose = "Validate client and node payloads against shared message definitions." }
    ]
    forbids = [
        ael.Forbid(ref.component("chat")) { reason = "Cloud dispatch must remain available when the optional bot is absent." }
    ]
    implements = [ref.interface("node_frames")]
}
impl.Bind(ref.component("hub")) {
    owns = [impl.glob("apps/hub-worker/**")]
}

ael.Component("console") {
    title = "Browser task center"
    statement = "The browser combines HTTP snapshots with live events to manage tasks without a chat gateway."
    uses = [
        ael.Use(ref.component("wire")) { purpose = "Render typed run snapshots and board updates." }
    ]
    forbids = [
        ael.Forbid(ref.component("chat")) { reason = "The README requires full browser operation without Discord." }
        ael.Forbid(ref.component("hub")) { reason = "Browser bundles must access D1 through the Worker API." }
    ]
}
impl.Bind(ref.component("console")) {
    owns = [impl.glob("apps/web/**")]
}

ael.Component("chat") {
    title = "Discord integration"
    statement = "The bot translates conversations into Hub requests and maintains its own local conversation history."
    uses = [
        ael.Use(ref.component("wire")) { purpose = "Translate Hub results into Discord tool responses." }
    ]
}
impl.Bind(ref.component("chat")) {
    owns = [impl.glob("apps/discord-bot/**")]
}

ael.Component("cli") {
    title = "Command line interface"
    statement = "The ahub entrypoint parses commands and selects client, node management or update actions."
    uses = [
        ael.Use(ref.component("client")) { purpose = "Submit commands over HTTP." }
        ael.Use(ref.component("settings")) { purpose = "Load profiles and node configuration." }
        ael.Use(ref.component("executor")) { purpose = "Probe agents and invoke desktop integration." }
        ael.Use(ref.component("privacy")) { purpose = "Filter output before presentation." }
        ael.Use(ref.component("install")) { purpose = "Install services, skills and executable updates." }
        ael.Use(ref.component("node")) { purpose = "Start the outbound node session." }
    ]
}
impl.Bind(ref.component("cli")) {
    owns = [impl.glob("cmd/ahub/**"), impl.glob("internal/cli/**")]
}

ael.Component("client") {
    title = "Go API client"
    statement = "The HTTP adapter translates typed Go calls into authenticated requests to the configured Hub."
}
impl.Bind(ref.component("client")) {
    owns = [impl.glob("internal/api/**")]
}

ael.Component("node") {
    title = "Node session manager"
    statement = "The daemon maintains an outbound session and coordinates local execution across connection interruptions."
    uses = [
        ael.Use(ref.component("client")) { purpose = "Claim runs and report completion over HTTP." }
        ael.Use(ref.component("executor")) { purpose = "Start and cancel local runs." }
        ael.Use(ref.component("settings")) { purpose = "Load workspace and node limits." }
        ael.Use(ref.component("privacy")) { purpose = "Filter run results before submission." }
    ]
    consumes = [ref.interface("node_frames")]
}
impl.Bind(ref.component("node")) {
    owns = [impl.glob("internal/daemon/**")]
}

ael.Component("executor") {
    title = "Agent execution drivers"
    statement = "Drivers adapt local agent protocols and supervise child processes for each assigned run."
    uses = [
        ael.Use(ref.component("settings")) { purpose = "Resolve agent binaries and workspace configuration." }
        ael.Use(ref.component("client")) { purpose = "Accept run records and emit typed events." }
        ael.Use(ref.component("privacy")) { purpose = "Redact desktop bridge diagnostics." }
    ]
    forbids = [
        ael.Forbid(ref.component("node")) { reason = "Agent drivers must not acquire the daemon session or its node credentials." }
    ]
}
impl.Bind(ref.component("executor")) {
    owns = [impl.glob("internal/runner/**"), impl.glob("internal/agydesktop/**")]
}

ael.Component("settings") {
    title = "Local configuration"
    statement = "The configuration package manages node identity and workspace settings across CLI and daemon invocations."
}
impl.Bind(ref.component("settings")) {
    owns = [impl.glob("internal/config/**")]
}

ael.Component("privacy") {
    title = "Output redaction"
    statement = "Shared filters remove sensitive values from local output before it crosses reporting boundaries."
}
impl.Bind(ref.component("privacy")) {
    owns = [impl.glob("internal/redact/**")]
}

ael.Component("install") {
    title = "Installation and upgrades"
    statement = "Service registration, embedded skills and executable updates keep the local node installation usable across restarts."
    uses = [
        ael.Use(ref.component("settings")) { purpose = "Locate node files for service activation." }
        ael.Use(ref.component("node")) { purpose = "Coordinate service startup with daemon lifecycle." }
        ael.Use(ref.component("client")) { purpose = "Read release information for updates." }
    ]
}
impl.Bind(ref.component("install")) {
    owns = [impl.glob("internal/service/**"), impl.glob("internal/selfupdate/**"), impl.glob("skills/**")]
}

ael.Component("verification") {
    title = "Independent verification"
    statement = "CI exercises public contracts and checks verifier immutability independently of production release entrypoints."
}
impl.Bind(ref.component("verification")) {
    owns = [impl.glob("evals/**"), impl.glob("scripts/**")]
}

# docs/schemas/ws-frames.schema.json
ael.Interface("node_frames") {
    title = "Node session frames"
    statement = "The node announces its session and streams run state over an outbound WebSocket to the Worker."
    mechanism = "wire"
    compatibility = "Coordinate frame changes across the JSON schema, TypeScript contracts and Go daemon before release."
    delivery = "Wake messages accelerate discovery. Reconnecting nodes must scan for queued work after hello."
}
impl.Bind(ref.interface("node_frames")) {
    code = [impl.symbol("NodeHelloFrame"), impl.symbol("RunStateFrame")]
    verified_by = [impl.symbol("TestServeClaimsImmediatelyAfterHello"), impl.symbol("TestServeClaimsImmediatelyOnHubWake")]
}

# Lease phases group claimed, running and needs_approval under leased.
ael.State(ref.component("hub"), "lease") {
    title = "Run lease ownership"
    statement = "D1 records the active lease owner so stale workers cannot overwrite a terminal result."
    form = "store"
    persistence = "disk"
    consistency = "Conditional updates arbitrate competing claims and completion versus expiry."
    phases = ["queued", "leased", "terminal"]
    transitions = [
        ael.Transition {from = "queued", to = "leased", via = [ref.component("hub").operation("claim")]}
        ael.Transition {from = "leased", to = "terminal", via = [ref.component("hub").operation("complete"), ref.component("hub").operation("expire"), ref.component("hub").operation("cancel")]}
        ael.Transition {from = "queued", to = "terminal", via = [ref.component("hub").operation("cancel")]}
    ]
}
ael.Decision("no_replay") {
    title = "Fail abandoned leases"
    statement = "The scheduler fails expired attempts and reserves a new run identity for explicit retries."
    rationale = "A disconnected agent may already have modified the workspace before its acknowledgement was lost."
    rejected_alternatives = {"automatic_requeue" = "Replaying a non-idempotent edit can corrupt the workspace."}
    governs = [ref.component("hub").operation("expire")]
}

ael.State(ref.component("node"), "slots") {
    title = "Local execution slots"
    statement = "The daemon guards active directories and cancellation handles under one mutex during admission and cleanup."
    form = "pool"
    concurrency = "mutex"
}
ael.Config(ref.component("settings"), "max_concurrency") {
    title = "Node concurrency limit"
    statement = "Node configuration defaults nonpositive concurrency to four and caps parallel execution at sixteen."
    default = "4"
}
impl.Bind(ref.component("settings").config("max_concurrency")) { code = [impl.symbol("normalizeNodeConfig")] }

ael.State(ref.component("executor"), "process_group") {
    title = "Unix process group"
    statement = "Each managed Unix command starts a separate process group so cancellation reaches descendant processes."
    form = "model"
    persistence = "kernel"
}
ael.State(ref.component("console"), "tasks") {
    title = "Task center projection"
    statement = "The task store reconciles bounded snapshots with live updates to retain newer run data."
    form = "model"
}
impl.Bind(ref.component("console").state("tasks")) { code = [impl.symbol("TaskState")] }

ael.Invariant("terminal") {
    title = "Immutable terminal runs"
    statement = "Once a run ends, late completion attempts cannot change its recorded outcome."
    scope = [ref.component("hub")]
    category = "safety"
}
impl.Bind(ref.invariant("terminal")) { verified_by = [impl.symbol("TestInvariant_I2_TerminalImmutability")] }

ael.Invariant("no_replay") {
    title = "Expired attempt isolation"
    statement = "Lease expiry marks an abandoned active run failed with NODE_LEASE_EXPIRED and clears ownership."
    scope = [ref.component("hub")]
    category = "safety"
}
impl.Bind(ref.invariant("no_replay")) { verified_by = [impl.symbol("TestInvariantSuite::V05_LeaseExpireAndReap", file="evals/substrate/invariants_test.go")] }

ael.Invariant("exclusive") {
    title = "Exclusive workspace use"
    statement = "The daemon reserves each active work directory exclusively while respecting the configured concurrency limit."
    scope = [ref.component("node")]
    category = "safety"
}
impl.Bind(ref.invariant("exclusive")) { verified_by = [impl.symbol("TestInvariantSuite::I1_V02_WorkdirMutexAndConcurrency", file="evals/substrate/invariants_test.go")] }

ael.Invariant("clean_env") {
    title = "Child credential isolation"
    statement = "Child processes never inherit the parent Hub token through the environment allowlist."
    scope = [ref.component("executor")]
    category = "security"
}
impl.Bind(ref.invariant("clean_env")) { verified_by = [impl.symbol("TestBuildSanitizedEnvStripsSecretsAndInjectsLineage")] }

ael.Invariant("descendants") {
    title = "Unix cancellation scope"
    statement = "Cancelling a managed Unix run terminates its process group including surviving grandchildren."
    scope = [ref.component("executor")]
    category = "safety"
}
impl.Bind(ref.invariant("descendants")) { verified_by = [impl.symbol("TestInvariantSuite::I5_ProcessGroupCancelKillsGrandchild", file="evals/substrate/invariants_test.go")] }

ael.Invariant("freshness") {
    title = "Snapshot race protection"
    statement = "A bounded snapshot preserves newer run updates received while the snapshot was in flight."
    scope = [ref.component("console")]
    category = "safety"
}
impl.Bind(ref.invariant("freshness")) { verified_by = [impl.file("apps/web/test/wave0-web.test.mjs")] }

ael.Invariant("origin") {
    title = "Cookie origin boundary"
    statement = "The Worker rejects cross-site cookie authentication and gives explicit Bearer credentials precedence."
    scope = [ref.component("hub")]
    category = "security"
}
impl.Bind(ref.invariant("origin")) { verified_by = [impl.file("apps/hub-worker/src/auth.test.mjs")] }

ael.Operation(ref.component("hub"), "authenticate") {
    title = "Authenticate Hub requests"
    statement = "The Worker resolves the request principal before applying scope restrictions to protected operations."
    effects = ["io"]
    preserves = [ref.invariant("origin")]
    errors = {"UNAUTHORIZED" = "Credentials are absent or invalid.", "FORBIDDEN_SCOPE" = "Origin or scope policy denies access."}
}
impl.Bind(ref.component("hub").operation("authenticate")) {
    code = [impl.symbol("authenticateRequest"), impl.symbol("requireScope")]
    verified_by = [impl.file("apps/hub-worker/src/auth.test.mjs")]
}

ael.Operation(ref.component("hub"), "claim") {
    title = "Claim queued runs"
    statement = "Conditional D1 updates grant a node ownership of eligible queued work within its available capacity."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    post = ["Only successfully claimed rows may be dispatched."]
}
impl.Bind(ref.component("hub").operation("claim")) {
    code = [impl.symbol("claimRunsForNode")]
    verified_by = [impl.symbol("TestInvariantSuite::I1_V02_WorkdirMutexAndConcurrency", file="evals/substrate/invariants_test.go")]
}

ael.Operation(ref.component("hub"), "complete") {
    title = "Publish run outcome"
    statement = "The Worker checks node identity and lease ownership before committing a terminal result."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    preserves = [ref.invariant("terminal")]
    errors = {"INVALID_STATE_TRANSITION" = "A stale lease or inactive run rejects completion with HTTP 409.", "FORBIDDEN_SCOPE" = "A different node owns this run."}
}
impl.Bind(ref.component("hub").operation("complete")) {
    code = [impl.symbol("completeRun")]
    verified_by = [impl.symbol("TestInvariant_I2_TerminalImmutability")]
}

ael.Operation(ref.component("hub"), "expire") {
    title = "Reap expired leases"
    statement = "The scheduled sweep checks expiry again during the update so a concurrent renewal can win."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    preserves = [ref.invariant("no_replay")]
    post = ["Expired attempts leave the active set without automatic replay."]
}
impl.Bind(ref.component("hub").operation("expire")) {
    code = [impl.symbol("reapExpiredLeases")]
    verified_by = [impl.symbol("TestInvariantSuite::V05_LeaseExpireAndReap", file="evals/substrate/invariants_test.go")]
}

ael.Operation(ref.component("hub"), "cancel") {
    title = "Cancel outstanding work"
    statement = "The Worker conditionally cancels pending and active runs and clears their leases before returning."
    effects = ["io"]
    writes = [ref.component("hub").state("lease")]
    preserves = [ref.invariant("terminal")]
    post = ["A cancelled record does not prove that the remote process has stopped."]
}
impl.Bind(ref.component("hub").operation("cancel")) {
    code = [impl.symbol("cancelRun", file="apps/hub-worker/src/domains/runs/repo.ts")]
    verified_by = [impl.symbol("TestInvariantSuite::I5_ProcessGroupCancelKillsGrandchild", file="evals/substrate/invariants_test.go")]
}

ael.Operation(ref.component("node"), "connect") {
    title = "Resume node delivery"
    statement = "A successful hello triggers a claim scan even when the node missed every wake frame."
    effects = ["io"]
    interface = ref.interface("node_frames")
    errors = {"disconnect" = "Reconnect with backoff and rescan after the handshake."}
}
impl.Bind(ref.component("node").operation("connect")) {
    code = [impl.symbol("Daemon::connectAndServeSession", file="internal/daemon/daemon.go")]
    verified_by = [impl.symbol("TestServeClaimsImmediatelyAfterHello")]
}

ael.Operation(ref.component("node"), "admit") {
    title = "Reserve execution slots"
    statement = "The daemon serializes claim scans and reserves a free local workspace before launching a run."
    effects = ["io"]
    writes = [ref.component("node").state("slots")]
    preserves = [ref.invariant("exclusive")]
    pre = ["Use the current session nonce when claiming."]
}
impl.Bind(ref.component("node").operation("admit")) {
    code = [impl.symbol("Daemon::claimAndSpawn", file="internal/daemon/daemon.go"), impl.symbol("Daemon::trySpawnRun", file="internal/daemon/daemon.go")]
    verified_by = [impl.symbol("TestInvariantSuite::I1_V02_WorkdirMutexAndConcurrency", file="evals/substrate/invariants_test.go")]
}

ael.Operation(ref.component("node"), "finish") {
    title = "Report execution results"
    statement = "The daemon retries transient completion failures within a bounded budget without repeating local execution."
    effects = ["io"]
    errors = {"permanent" = "Stop submitting on a non-retryable response.", "exhausted" = "Log the failure and leave outstanding lease recovery to the Hub."}
}
impl.Bind(ref.component("node").operation("finish")) {
    code = [impl.symbol("Daemon::finishRun", file="internal/daemon/daemon.go")]
    verified_by = [impl.symbol("TestFinishRunRetriesTransientErrors")]
}

ael.Operation(ref.component("executor"), "environment") {
    title = "Construct child environment"
    statement = "The runner filters inherited variables before adding lineage and any explicitly supplied delegation credentials."
    effects = ael.EffectSpec {has = ["allocates"], forbids = ["io", "blocking"]}
    preserves = [ref.invariant("clean_env")]
    post = ["An empty delegation token leaves AHUB_TOKEN absent even when a result file is configured."]
}
impl.Bind(ref.component("executor").operation("environment")) {
    code = [impl.symbol("BuildBaseSanitizedEnv"), impl.symbol("BuildSanitizedEnv")]
    verified_by = [impl.symbol("TestBuildSanitizedEnvStripsSecretsAndInjectsLineage")]
}

ael.Operation(ref.component("executor"), "stop") {
    title = "Manage Unix process groups"
    statement = "Unix drivers start an isolated process group and escalate termination after the grace period."
    effects = ["io"]
    writes = [ref.component("executor").state("process_group")]
    preserves = [ref.invariant("descendants")]
    errors = {"start" = "Return the launch error without a managed process handle."}
}
impl.Bind(ref.component("executor").operation("stop")) {
    code = [impl.symbol("startManagedProcess", file="internal/runner/procgroup_posix.go"), impl.symbol("killProcessGroup", file="internal/runner/procgroup_posix.go")]
    verified_by = [impl.symbol("TestStartManagedProcessKillsGrandchildProcessGroup")]
}

ael.Operation(ref.component("console"), "hydrate") {
    title = "Reconcile browser state"
    statement = "The session hook merges socket snapshots and refreshes board resources omitted from reconnect snapshots."
    effects = ["io"]
    writes = [ref.component("console").state("tasks")]
    preserves = [ref.invariant("freshness")]
}
impl.Bind(ref.component("console").operation("hydrate")) {
    code = [impl.symbol("useHubSession")]
    verified_by = [impl.file("apps/web/test/wave0-web.test.mjs")]
}

ael.Operation(ref.component("console"), "merge") {
    title = "Merge run updates"
    statement = "The task store reconciles run metadata and limits pruning to the authoritative snapshot window."
    effects = ael.EffectSpec {has = ["allocates"], forbids = ["io", "blocking"]}
    writes = [ref.component("console").state("tasks")]
    preserves = [ref.invariant("freshness")]
    post = ["Keep runs outside the bounded snapshot window."]
}
impl.Bind(ref.component("console").operation("merge")) {
    code = [impl.symbol("useTaskStore"), impl.symbol("mergeRunRecordWithMeta")]
    verified_by = [impl.file("apps/web/test/wave0-web.test.mjs")]
}

ael.Flow("disconnect") {
    title = "Recover interrupted delivery"
    statement = "The scheduler distinguishes unclaimed work from abandoned leases when a node loses connectivity."
    mode = "recovery"
    trigger = "Node session disappears"
    recovers = [ref.component("hub").state("lease")]
    steps = [
        "For active attempts without renewal, the scheduled sweep checks expiry independently of reconnect."
        ref.component("hub").operation("expire")
        "On reconnect, scan only eligible queued work regardless of whether the sweep ran."
        ref.component("node").operation("connect")
        ref.component("hub").operation("claim")
    ]
}
impl.Bind(ref.flow("disconnect")) {
    verified_by = [impl.symbol("TestInvariant_I4_DisconnectZeroStarvation"), impl.symbol("TestInvariantSuite::V05_LeaseExpireAndReap", file="evals/substrate/invariants_test.go")]
}
