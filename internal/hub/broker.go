package hub

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/gray0128/agent-hub/internal/api"
)

const (
	wsSendBufferSize = 64
	wsWriteTimeout   = 10 * time.Second
)

type nodeSession struct {
	nodeID    string
	connNonce string
	conn      *websocket.Conn
	sendCh    chan []byte
	closeOnce sync.Once
}

func (n *nodeSession) close(code websocket.StatusCode, reason string) {
	n.closeOnce.Do(func() {
		close(n.sendCh)
		_ = n.conn.Close(code, reason)
	})
}

func (n *nodeSession) enqueue(raw []byte) {
	defer func() {
		// Guard against racing with close(n.sendCh).
		_ = recover()
	}()
	select {
	case n.sendCh <- raw:
	default:
	}
}

type streamSubscriber struct {
	id         string
	scopeRunID string // empty for global admin stream
	conn       *websocket.Conn
	sendCh     chan []byte
	closeOnce  sync.Once
}

func (sub *streamSubscriber) close(code websocket.StatusCode, reason string) {
	sub.closeOnce.Do(func() {
		close(sub.sendCh)
		_ = sub.conn.Close(code, reason)
	})
}

func (sub *streamSubscriber) enqueue(raw []byte) bool {
	defer func() {
		_ = recover()
	}()
	select {
	case sub.sendCh <- raw:
		return true
	default:
		return false
	}
}

// Broker manages live /ws/node and /ws/stream connections in memory,
// replacing the Cloudflare Durable Object (NodeHub) with direct goroutine channels.
type Broker struct {
	mu          sync.RWMutex
	nodes       map[string]*nodeSession
	subscribers map[string]*streamSubscriber
}

func NewBroker() *Broker {
	return &Broker{
		nodes:       make(map[string]*nodeSession),
		subscribers: make(map[string]*streamSubscriber),
	}
}

func (b *Broker) RegisterNode(nodeID, connNonce string, conn *websocket.Conn) *nodeSession {
	sess := &nodeSession{
		nodeID:    nodeID,
		connNonce: connNonce,
		conn:      conn,
		sendCh:    make(chan []byte, wsSendBufferSize),
	}
	b.mu.Lock()
	old := b.nodes[nodeID]
	b.nodes[nodeID] = sess
	b.mu.Unlock()
	if old != nil {
		old.close(websocket.StatusNormalClosure, "replaced by newer session")
	}
	return sess
}

func (b *Broker) UnregisterNode(sess *nodeSession) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.nodes[sess.nodeID] == sess {
		delete(b.nodes, sess.nodeID)
		return true
	}
	return false
}

func (b *Broker) ConnectedNodeIDs() map[string]bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	out := make(map[string]bool, len(b.nodes))
	for id := range b.nodes {
		out[id] = true
	}
	return out
}

func (b *Broker) WakeNode(nodeID, reason, runID string) {
	frame := map[string]interface{}{
		"type":   "hub.wake",
		"reason": reason,
	}
	if runID != "" {
		frame["run_id"] = runID
	}
	raw, err := json.Marshal(frame)
	if err != nil {
		return
	}
	b.mu.RLock()
	sess := b.nodes[nodeID]
	b.mu.RUnlock()
	if sess != nil {
		sess.enqueue(raw)
	}
}

func (b *Broker) AbortRun(nodeID, runID, reason string) {
	raw, err := json.Marshal(map[string]interface{}{
		"type":   "hub.abort",
		"run_id": runID,
		"reason": reason,
	})
	if err != nil {
		return
	}
	b.mu.RLock()
	sess := b.nodes[nodeID]
	b.mu.RUnlock()
	if sess != nil {
		sess.enqueue(raw)
	}
}

func (b *Broker) RegisterStream(scopeRunID string, conn *websocket.Conn) *streamSubscriber {
	sub := &streamSubscriber{
		id:         NewID("sub_"),
		scopeRunID: scopeRunID,
		conn:       conn,
		sendCh:     make(chan []byte, wsSendBufferSize),
	}
	b.mu.Lock()
	b.subscribers[sub.id] = sub
	b.mu.Unlock()
	return sub
}

func (b *Broker) UnregisterStream(sub *streamSubscriber) {
	b.mu.Lock()
	delete(b.subscribers, sub.id)
	b.mu.Unlock()
}

func (b *Broker) broadcast(scopeRunID string, payload interface{}) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	b.mu.RLock()
	targets := make([]*streamSubscriber, 0, len(b.subscribers))
	for _, sub := range b.subscribers {
		if sub.scopeRunID == "" || (scopeRunID != "" && sub.scopeRunID == scopeRunID) {
			targets = append(targets, sub)
		}
	}
	b.mu.RUnlock()

	for _, sub := range targets {
		if !sub.enqueue(raw) {
			// Slow consumer: drop connection so it reconnects and re-hydrates via snapshot.
			sub.close(websocket.StatusPolicyViolation, "slow consumer")
		}
	}
}

func (b *Broker) BroadcastNodeStatus(node api.NodeRecord) {
	b.broadcast("", map[string]interface{}{
		"type": "node.status",
		"node": node,
	})
}

func (b *Broker) BroadcastRunUpdated(run api.RunRecord) {
	b.broadcast(run.ID, map[string]interface{}{
		"type": "run.updated",
		"run":  run,
	})
}

func (b *Broker) BroadcastRunEvents(runID string, events []api.RunEventItem) {
	if len(events) == 0 {
		return
	}
	b.broadcast(runID, map[string]interface{}{
		"type":   "run.events",
		"run_id": runID,
		"events": events,
	})
}

func (b *Broker) BroadcastNativeEvent(ev api.NativeEventRecord, openInteractionCount int) {
	b.broadcast("", map[string]interface{}{
		"type":                   "native_event.upserted",
		"event":                  ev,
		"open_interaction_count": openInteractionCount,
	})
}

func (b *Broker) CloseAll() {
	b.mu.Lock()
	nodes := make([]*nodeSession, 0, len(b.nodes))
	for _, n := range b.nodes {
		nodes = append(nodes, n)
	}
	subs := make([]*streamSubscriber, 0, len(b.subscribers))
	for _, s := range b.subscribers {
		subs = append(subs, s)
	}
	b.nodes = make(map[string]*nodeSession)
	b.subscribers = make(map[string]*streamSubscriber)
	b.mu.Unlock()

	for _, n := range nodes {
		n.close(websocket.StatusGoingAway, "hub shutting down")
	}
	for _, s := range subs {
		s.close(websocket.StatusGoingAway, "hub shutting down")
	}
}

func runWritePump(ctx context.Context, conn *websocket.Conn, sendCh <-chan []byte) {
	for {
		select {
		case <-ctx.Done():
			return
		case raw, ok := <-sendCh:
			if !ok {
				return
			}
			wctx, cancel := context.WithTimeout(ctx, wsWriteTimeout)
			err := conn.Write(wctx, websocket.MessageText, raw)
			cancel()
			if err != nil {
				return
			}
		}
	}
}
