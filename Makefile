export PATH := /opt/homebrew/bin:$(HOME)/.local/bin:$(HOME)/.bun/bin:$(PATH)

VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
LDFLAGS := -s -w -X main.version=$(VERSION)

.PHONY: build-go build-fakeagent build-cross build-web build-web-eval \
	build-discord-bot test-discord-bot \
	test-unit _test-go _test-contracts _test-worker _test-web \
	eval-immutability eval-schema lint-hygiene lint-context ael-check eval-selftest \
	eval-fast eval-substrate eval-contract eval-agent eval-live \
	eval-ui-smoke eval-ui

build-go:
	mkdir -p bin
	CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o bin/ahub ./cmd/ahub

build-fakeagent:
	mkdir -p bin
	CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/ahub-fakeagent ./evals/substrate/fakeagent

build-cross:
	mkdir -p bin/dist
	GOOS=darwin  GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o bin/dist/ahub-darwin-arm64 ./cmd/ahub
	GOOS=darwin  GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o bin/dist/ahub-darwin-amd64 ./cmd/ahub
	GOOS=linux   GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o bin/dist/ahub-linux-amd64 ./cmd/ahub
	GOOS=linux   GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o bin/dist/ahub-linux-arm64 ./cmd/ahub
	GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -ldflags="$(LDFLAGS)" -o bin/dist/ahub-windows-amd64.exe ./cmd/ahub

build-web:
	pnpm --filter @ahub/web build
	@test -d apps/web/dist/assets || { echo "ERROR: apps/web/dist/assets not found" >&2; exit 1; }
	@if grep -rq "__AHUB_EVAL__" apps/web/dist/assets; then echo "ERROR: __AHUB_EVAL__ leaked into production bundle" >&2; exit 1; fi

build-web-eval:
	VITE_AHUB_EVAL=1 pnpm --filter @ahub/web build
	@test -d apps/web/dist-eval/assets || { echo "ERROR: apps/web/dist-eval/assets not found" >&2; exit 1; }

build-discord-bot:
	pnpm --filter @ahub/discord-bot build

test-discord-bot:
	pnpm --filter @ahub/discord-bot test

_test-go:
	CGO_ENABLED=0 go test ./cmd/... ./internal/...

_test-contracts:
	pnpm --filter @ahub/contracts test

_test-worker:
	pnpm --filter @ahub/hub-worker test

_test-web:
	pnpm --filter @ahub/web test

test-unit: _test-go _test-contracts _test-worker _test-web

# Enforce [eval-only] / Eval-Break-Glass immutable verifier commit boundary
eval-immutability:
	node scripts/check-eval-immutability.mjs

eval-schema:
	node evals/substrate/validate-schemas.mjs

lint-hygiene:
	node evals/web/lint-hygiene.mjs

lint-context:
	node --test scripts/context-policy.test.mjs
	node scripts/context-policy.mjs

ael-check:
	ael check --no-daemon --strict --depth

eval-selftest:
	node evals/selftest.mjs

# Tier 0 (< 10s): Edit-cycle fast gate (schemas + hygiene + planted-error selftest + contracts + Go/Worker/Web unit tests)
eval-fast:
	@$(MAKE) --no-print-directory -j8 lint-context eval-schema lint-hygiene eval-selftest _test-contracts _test-worker _test-web _test-go

# Tier 1 (~35-45s): Real workerd + migrated D1 + Go daemon + fakeagent invariants (I-01..I-21 + M1 + ACP)
eval-substrate: build-go build-fakeagent
	mkdir -p apps/web/dist
	go test -count=1 -parallel 4 ./evals/substrate -run TestInvariant

# Tier 1 (~20-35s): Single-pass isolated Plane 2 CLI contract gate (E-01..E-15, zero LLM)
eval-contract: build-go build-fakeagent
	node --test scripts/list-cli.test.mjs
	mkdir -p apps/web/dist
	python3 evals/agent-cli/harness.py --driver cli-contract-replay --repeat 1

eval-agent: eval-contract

# Tier 2 (on-demand / pre-release): Real LLM CLI blind evaluation (Pass^3 across E-01..E-15)
eval-live: build-go build-fakeagent
	mkdir -p apps/web/dist
	python3 evals/agent-cli/harness.py --driver live-cli --repeat 3

# Tier 1 (~15-30s): Isolated dist-eval headless Chrome smoke gate
eval-ui-smoke: build-go build-fakeagent build-web-eval
	node evals/web/cdp-runtime-eval.mjs --phase=smoke

# Tier 2 (<= 120s): Full 11-phase headless Chrome CDP runtime parity + CLS + JSHeapUsedSize gate
eval-ui: build-go build-fakeagent build-web-eval
	node evals/web/cdp-runtime-eval.mjs
