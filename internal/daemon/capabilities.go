package daemon

import (
	"context"
	"reflect"
	"sync"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/runner"
)

const (
	defaultCatalogProbeTimeout  = 15 * time.Second
	defaultCatalogCacheTTL      = 10 * time.Minute
	defaultCatalogFallbackRetry = 30 * time.Second
)

func defaultCapabilitiesAliases() map[string]string {
	return map[string]string{
		"carbon":   "gemini-4-carbon-high",
		"argon":    "gemini-4-argon-high",
		"hydrogen": "gemini-4-hydrogen-high",
		"neon":     "gemini-4-neon-high",
		"flash":    "gemini-3.8-flash-high",
		"opus":     "claude-opus-5-5-high",
		"sonnet":   "claude-sonnet-5-5-high",
	}
}

func (d *Daemon) probeCapabilities() map[string]interface{} {
	d.mu.Lock()
	cachedSnap := cloneAgentCapsMap(d.cachedAgentCaps)
	d.mu.Unlock()

	agents := make(map[string]api.AgentCapability, len(d.cfg.Agents))
	for name, cfg := range d.cfg.Agents {
		if !config.IsValidAgentName(name) {
			continue
		}
		proto := cfg.EffectiveProtocol()
		available := runner.LookupAgentAvailable(name, cfg)
		defModel, defEffort := runner.ResolveConfiguredDefaults(name, cfg)

		if !cfg.Enabled || !available {
			agents[name] = runner.SanitizeAgentCapability(api.AgentCapability{
				Enabled:       cfg.Enabled,
				Available:     available,
				Protocol:      proto,
				DefaultModel:  defModel,
				DefaultEffort: defEffort,
				CatalogStatus: "fallback",
				Models:        []api.ModelCapability{},
			})
			continue
		}

		if cached, ok := cachedSnap[name]; ok {
			entry := cloneAgentCapability(cached)
			entry.Enabled = cfg.Enabled
			entry.Protocol = proto
			if proto == config.AgentProtocolACP {
				entry.Available = available && cached.Available
			} else {
				entry.Available = available
			}
			if defModel != "" {
				entry.DefaultModel = defModel
			}
			if defEffort != "" {
				entry.DefaultEffort = defEffort
			}
			if entry.DefaultModel != "" && entry.DefaultEffort != "" {
				runner.ApplyActiveModelDefaultEffort(entry.Models, entry.DefaultModel, entry.DefaultEffort)
			}
			agents[name] = runner.SanitizeAgentCapability(entry)
			continue
		}

		agents[name] = runner.SanitizeAgentCapability(api.AgentCapability{
			Enabled:       cfg.Enabled,
			Available:     available,
			Protocol:      proto,
			DefaultModel:  defModel,
			DefaultEffort: defEffort,
			CatalogStatus: "pending",
			Models:        []api.ModelCapability{},
		})
	}

	return map[string]interface{}{
		"agents":  agents,
		"aliases": defaultCapabilitiesAliases(),
	}
}

func hasFallbackAgentCap(caps map[string]api.AgentCapability) bool {
	for _, cap := range caps {
		if cap.CatalogStatus == "fallback" {
			return true
		}
	}
	return false
}

func (d *Daemon) runCatalogRefreshLoop(ctx context.Context) {
	hasFallback := d.refreshModelCatalogsOnce(ctx, false)
	for {
		ttl := d.catalogCacheTTL
		if ttl <= 0 {
			ttl = defaultCatalogCacheTTL
		}
		wait := ttl
		if hasFallback {
			retry := d.catalogFallbackRetry
			if retry <= 0 {
				retry = defaultCatalogFallbackRetry
			}
			if retry < wait {
				wait = retry
			}
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			hasFallback = d.refreshModelCatalogsOnce(ctx, true)
		}
	}
}

func (d *Daemon) refreshModelCatalogsAsync(ctx context.Context) {
	_ = d.refreshModelCatalogsOnce(ctx, false)
}

func (d *Daemon) refreshModelCatalogsOnce(ctx context.Context, force bool) bool {
	ttl := d.catalogCacheTTL
	if ttl <= 0 {
		ttl = defaultCatalogCacheTTL
	}
	timeout := d.catalogProbeTimeout
	if timeout <= 0 {
		timeout = defaultCatalogProbeTimeout
	}

	d.mu.Lock()
	if d.capRefreshInFlight || (!force && len(d.cachedAgentCaps) > 0 && time.Since(d.cachedCapsAt) < ttl && !hasFallbackAgentCap(d.cachedAgentCaps)) {
		hasFB := hasFallbackAgentCap(d.cachedAgentCaps)
		d.mu.Unlock()
		return hasFB
	}
	prevCaps := cloneAgentCapsMap(d.cachedAgentCaps)
	hadCached := len(d.cachedAgentCaps) > 0
	d.capRefreshInFlight = true
	d.mu.Unlock()

	defer func() {
		d.mu.Lock()
		d.capRefreshInFlight = false
		d.mu.Unlock()
	}()

	type probeTarget struct {
		name string
		cfg  config.AgentConfig
	}
	targets := make([]probeTarget, 0, len(d.cfg.Agents))
	for name, cfg := range d.cfg.Agents {
		if !config.IsValidAgentName(name) || !cfg.Enabled || !runner.LookupAgentAvailable(name, cfg) {
			continue
		}
		targets = append(targets, probeTarget{name: name, cfg: cfg})
	}
	if len(targets) == 0 {
		return false
	}

	probed := make(map[string]api.AgentCapability, len(targets))
	var probeMu sync.Mutex
	var wg sync.WaitGroup
	for _, target := range targets {
		wg.Add(1)
		go func(name string, cfg config.AgentConfig) {
			defer wg.Done()
			if ctx.Err() != nil {
				return
			}
			probeCtx, cancelProbe := context.WithTimeout(ctx, timeout)
			cap, _ := runner.DriverFor(name, cfg).Probe(probeCtx, cfg)
			cancelProbe()
			if cap.Protocol == "" {
				cap.Protocol = cfg.EffectiveProtocol()
			}
			sanitized := runner.SanitizeAgentCapability(cap)
			probeMu.Lock()
			probed[name] = sanitized
			probeMu.Unlock()
		}(target.name, target.cfg)
	}
	wg.Wait()

	if ctx.Err() != nil {
		return false
	}

	hasFallback := hasFallbackAgentCap(probed)
	changed := !hadCached || !reflect.DeepEqual(prevCaps, probed)

	d.mu.Lock()
	d.cachedAgentCaps = probed
	d.cachedCapsAt = time.Now()
	conn := d.conn
	nonce := d.connNonce
	ws := cloneWorkspaces(d.cachedWorkspaces)
	d.mu.Unlock()

	if changed && len(probed) > 0 && conn != nil && nonce != "" {
		d.sendHelloRefresh(conn, nonce, ws)
	}
	return hasFallback
}

func cloneAgentCapability(in api.AgentCapability) api.AgentCapability {
	out := in
	if in.Models != nil {
		models := make([]api.ModelCapability, len(in.Models))
		for i, m := range in.Models {
			efforts := []string{}
			if len(m.Efforts) > 0 {
				efforts = append([]string(nil), m.Efforts...)
			}
			m.Efforts = efforts
			models[i] = m
		}
		out.Models = models
	} else {
		out.Models = []api.ModelCapability{}
	}
	return out
}

func cloneAgentCapsMap(in map[string]api.AgentCapability) map[string]api.AgentCapability {
	out := make(map[string]api.AgentCapability, len(in))
	for k, v := range in {
		out[k] = cloneAgentCapability(v)
	}
	return out
}
