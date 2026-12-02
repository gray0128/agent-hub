package daemon

import (
	"context"
	"time"

	"github.com/gray0128/agent-hub/internal/api"
	"github.com/gray0128/agent-hub/internal/config"
	"github.com/gray0128/agent-hub/internal/runner"
)

const (
	defaultCatalogProbeTimeout = 4 * time.Second
	defaultCatalogCacheTTL     = 10 * time.Minute
)

func defaultCapabilitiesAliases() map[string]string {
	return map[string]string{
		"carbon":   "gemini-4-carbon-high",
		"argon":    "gemini-4-argon-high",
		"hydrogen": "gemini-4-hydrogen-high",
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

func (d *Daemon) refreshModelCatalogsAsync(ctx context.Context) {
	ttl := d.catalogCacheTTL
	if ttl <= 0 {
		ttl = defaultCatalogCacheTTL
	}
	timeout := d.catalogProbeTimeout
	if timeout <= 0 {
		timeout = defaultCatalogProbeTimeout
	}

	d.mu.Lock()
	if d.capRefreshInFlight || (len(d.cachedAgentCaps) > 0 && time.Since(d.cachedCapsAt) < ttl) {
		d.mu.Unlock()
		return
	}
	d.capRefreshInFlight = true
	d.mu.Unlock()

	defer func() {
		d.mu.Lock()
		d.capRefreshInFlight = false
		d.mu.Unlock()
	}()

	probed := make(map[string]api.AgentCapability, len(d.cfg.Agents))

	for name, cfg := range d.cfg.Agents {
		if ctx.Err() != nil {
			return
		}
		if !config.IsValidAgentName(name) || !cfg.Enabled || !runner.LookupAgentAvailable(name, cfg) {
			continue
		}
		probeCtx, cancelProbe := context.WithTimeout(ctx, timeout)
		cap, _ := runner.DriverFor(name, cfg).Probe(probeCtx, cfg)
		cancelProbe()
		if cap.Protocol == "" {
			cap.Protocol = cfg.EffectiveProtocol()
		}
		probed[name] = runner.SanitizeAgentCapability(cap)
	}

	if ctx.Err() != nil {
		return
	}

	d.mu.Lock()
	d.cachedAgentCaps = probed
	d.cachedCapsAt = time.Now()
	conn := d.conn
	nonce := d.connNonce
	ws := cloneWorkspaces(d.cachedWorkspaces)
	d.mu.Unlock()

	if len(probed) > 0 && conn != nil && nonce != "" {
		d.sendHelloRefresh(conn, nonce, ws)
	}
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
