.PHONY: test ael-check build build-hub build-cross clean

VERSION ?= dev
LDFLAGS := -s -w -X main.version=$(VERSION)

test:
	go test -race ./...

ael-check:
	ael --no-daemon check --strict --depth

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/ahub ./cmd/ahub

build-hub:
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/ahub-hub ./cmd/ahub-hub

build-cross:
	@mkdir -p bin/dist
	CGO_ENABLED=0 GOOS=darwin  GOARCH=arm64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/dist/ahub-darwin-arm64 ./cmd/ahub
	CGO_ENABLED=0 GOOS=darwin  GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/dist/ahub-darwin-amd64 ./cmd/ahub
	CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/dist/ahub-linux-amd64 ./cmd/ahub
	CGO_ENABLED=0 GOOS=linux   GOARCH=arm64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/dist/ahub-linux-arm64 ./cmd/ahub
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/dist/ahub-windows-amd64.exe ./cmd/ahub
	CGO_ENABLED=0 GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/dist/ahub-hub-linux-amd64 ./cmd/ahub-hub
	CGO_ENABLED=0 GOOS=linux   GOARCH=arm64 go build -trimpath -ldflags "$(LDFLAGS)" -o bin/dist/ahub-hub-linux-arm64 ./cmd/ahub-hub

clean:
	rm -rf bin/
