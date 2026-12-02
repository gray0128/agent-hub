package substrate

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// RFC-0002 Discord Bot console against the real local worker (07 I-18, I-19): Ed25519 inbound signatures,
// the user whitelist and the confirmed `/ahub run` dispatch. Every Discord ID and token here is a placeholder
// and the key pair is generated per run.

type discordHit struct {
	Method string
	Path   string
	Auth   string
	Body   map[string]interface{}
}

type mockDiscord struct {
	srv    *httptest.Server
	mu     sync.Mutex
	apps   map[string]map[string]string
	hits   []discordHit
	msgSeq int
}

func newMockDiscord() *mockDiscord {
	m := &mockDiscord{apps: map[string]map[string]string{}}
	m.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]interface{}
		_ = json.Unmarshal(raw, &body)
		auth := r.Header.Get("Authorization")
		m.mu.Lock()
		m.hits = append(m.hits, discordHit{Method: r.Method, Path: r.URL.Path, Auth: auth, Body: body})
		app, known := m.apps[strings.TrimPrefix(auth, "Bot ")]
		m.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/applications/@me":
			if !known {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"message":"401: Unauthorized"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(app)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/channels/") && strings.HasSuffix(r.URL.Path, "/messages"):
			if !known {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"message":"401: Unauthorized"}`))
				return
			}
			m.mu.Lock()
			m.msgSeq++
			msgID := fmt.Sprintf("7100000000000%05d", m.msgSeq)
			m.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"id": msgID})
		case r.Method == http.MethodPatch && strings.HasPrefix(r.URL.Path, "/channels/") && strings.Contains(r.URL.Path, "/messages/"):
			if !known {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"message":"401: Unauthorized"}`))
				return
			}
			parts := strings.Split(r.URL.Path, "/")
			msgID := parts[len(parts)-1]
			_ = json.NewEncoder(w).Encode(map[string]interface{}{"id": msgID})
		case strings.HasPrefix(r.URL.Path, "/webhooks/"):
			_, _ = w.Write([]byte(`{"id":"700000000000000001"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"message":"Unknown route"}`))
		}
	}))
	return m
}

func (m *mockDiscord) register(botToken, appID, publicKeyHex string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.apps[botToken] = map[string]string{"id": appID, "verify_key": publicKeyHex, "name": "eval-bot"}
}

// waitEdit returns the last PATCH of the deferred reply for one interaction token.
func (m *mockDiscord) waitEdit(t *testing.T, interactionToken string, timeout time.Duration) map[string]interface{} {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		m.mu.Lock()
		var found map[string]interface{}
		for _, hit := range m.hits {
			if hit.Method == http.MethodPatch && strings.Contains(hit.Path, "/"+interactionToken+"/messages/@original") {
				found = hit.Body
			}
		}
		m.mu.Unlock()
		if found != nil {
			return found
		}
		if time.Now().After(deadline) {
			t.Fatalf("no @original edit for interaction token %s within %s", interactionToken, timeout)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func discordCustomIDs(message map[string]interface{}) []string {
	var out []string
	rows, _ := message["components"].([]interface{})
	for _, row := range rows {
		comps, _ := row.(map[string]interface{})["components"].([]interface{})
		for _, c := range comps {
			if id, ok := c.(map[string]interface{})["custom_id"].(string); ok {
				out = append(out, id)
			}
		}
	}
	return out
}

func TestInvariant_DiscordInteractions(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)

	const (
		appID      = "100000000000000001"
		userOK     = "200000000000000001"
		userOther  = "200000000000000009"
		botToken   = "eval-bot-token-placeholder-0001"
		runIDLabel = "ahub.source=discord"
	)

	wsRoot := filepath.Join(h.tmpDir, "workspaces", "discord-root")
	h.makeWorkspaceDir(filepath.Join("discord-root", "proj-discord"))
	macTok := h.createKey("macmini-node-discord", "node", "macmini", []string{"macmini"}, 0)
	h.startDaemon("macmini", macTok, "", wsRoot, 2)
	ownerKeyID, _ := h.createKeyWithWebhook("discord-owner", "admin", "", []string{}, 1, "", "")

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate Ed25519 key: %v", err)
	}
	pubHex := hex.EncodeToString(pub)
	h.discord.register(botToken, appID, pubHex)

	st, raw := h.doJSON(http.MethodPost, "/api/v1/discord/apps", h.adminToken, map[string]interface{}{
		"application_id":   appID,
		"public_key":       pubHex,
		"bot_token":        botToken,
		"key_id":           ownerKeyID,
		"allowed_user_ids": []string{userOK},
	})
	if st != http.StatusCreated {
		t.Fatalf("register Discord bot failed (%d): %s", st, string(raw))
	}
	if strings.Contains(string(raw), botToken) {
		t.Fatalf("registration response leaked the Bot token: %s", string(raw))
	}
	st, raw = h.doJSON(http.MethodPost, "/api/v1/discord/apps", h.adminToken, map[string]interface{}{
		"application_id":   "100000000000000002",
		"public_key":       pubHex,
		"bot_token":        botToken,
		"key_id":           ownerKeyID,
		"allowed_user_ids": []string{},
	})
	if st != http.StatusBadRequest || h.queryD1Count("SELECT COUNT(*) FROM discord_apps") != 1 {
		t.Fatalf("I-18: empty whitelist must be rejected with 400 and no row, got (%d): %s", st, string(raw))
	}

	post := func(payload map[string]interface{}, sign bool, signer ed25519.PrivateKey) (int, map[string]interface{}) {
		t.Helper()
		body, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, h.hubURL+"/api/v1/discord/interactions/"+appID, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if sign {
			ts := strconv.FormatInt(time.Now().Unix(), 10)
			sig := ed25519.Sign(signer, append([]byte(ts), body...))
			req.Header.Set("X-Signature-Ed25519", hex.EncodeToString(sig))
			req.Header.Set("X-Signature-Timestamp", ts)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("interaction request failed: %v", err)
		}
		defer resp.Body.Close()
		out := map[string]interface{}{}
		respRaw, _ := io.ReadAll(resp.Body)
		_ = json.Unmarshal(respRaw, &out)
		return resp.StatusCode, out
	}
	seq := 0
	interaction := func(typ int, userID string, data map[string]interface{}) map[string]interface{} {
		seq++
		id := fmt.Sprintf("41000000000000%04d", seq)
		p := map[string]interface{}{"id": id, "application_id": appID, "type": typ, "token": "eval-itok-" + id}
		if userID != "" {
			p["member"] = map[string]interface{}{"user": map[string]interface{}{"id": userID}}
		}
		if data != nil {
			p["data"] = data
		}
		return p
	}

	t.Run("I18_SignedPingUnsignedAndForged", func(t *testing.T) {
		st, out := post(map[string]interface{}{"id": "410000000000009999", "application_id": appID, "type": 1, "token": "x"}, true, priv)
		if st != http.StatusOK || out["type"] != float64(1) {
			t.Fatalf("signed PING must return {type:1}, got (%d): %v", st, out)
		}
		st, out = post(map[string]interface{}{"id": "410000000000009998", "application_id": appID, "type": 1, "token": "x"}, false, priv)
		if st != http.StatusUnauthorized {
			t.Fatalf("unsigned request must return 401, got (%d): %v", st, out)
		}
		_, forger, _ := ed25519.GenerateKey(rand.Reader)
		st, _ = post(map[string]interface{}{"id": "410000000000009997", "application_id": appID, "type": 1, "token": "x"}, true, forger)
		if st != http.StatusUnauthorized {
			t.Fatalf("request signed by another key must return 401, got %d", st)
		}
	})

	runCommand := map[string]interface{}{
		"name": "ahub",
		"options": []interface{}{map[string]interface{}{
			"type": 1,
			"name": "run",
			"options": []interface{}{
				map[string]interface{}{"name": "node", "type": 3, "value": "macmini"},
				map[string]interface{}{"name": "workdir", "type": 3, "value": "proj-discord"},
				map[string]interface{}{"name": "agent", "type": 3, "value": "agy"},
				map[string]interface{}{"name": "prompt", "type": 3, "value": `{"directives":[{"op":"sleep","ms":20}]}`},
			},
		}},
	}

	t.Run("I18_WhitelistDenyHasNoWrites", func(t *testing.T) {
		st, out := post(interaction(2, userOther, runCommand), true, priv)
		data, _ := out["data"].(map[string]interface{})
		if st != http.StatusOK || out["type"] != float64(4) || data["flags"] != float64(64) {
			t.Fatalf("non-whitelisted user must get an ephemeral deny, got (%d): %v", st, out)
		}
		time.Sleep(300 * time.Millisecond)
		if n := h.queryD1Count("SELECT COUNT(*) FROM discord_run_drafts"); n != 0 {
			t.Fatalf("I-18: deny path wrote %d drafts", n)
		}
	})

	t.Run("I19_ConfirmedRunIsDepthZeroLabeledAndIdempotent", func(t *testing.T) {
		start := interaction(2, userOK, runCommand)
		st, out := post(start, true, priv)
		if st != http.StatusOK || out["type"] != float64(5) {
			t.Fatalf("run command must defer with type 5, got (%d): %v", st, out)
		}
		startID := start["id"].(string)
		confirmID := "ahub:v1:run:" + startID + ":confirm"
		card := h.discord.waitEdit(t, start["token"].(string), 10*time.Second)
		if ids := discordCustomIDs(card); len(ids) != 1 || ids[0] != confirmID {
			t.Fatalf("confirmation card must carry exactly %s, got %v", confirmID, ids)
		}
		if n := h.queryD1Count("SELECT COUNT(*) FROM runs WHERE idempotency_key = 'run:discord:" + startID + "'"); n != 0 {
			t.Fatalf("run dispatched before confirmation (%d rows)", n)
		}

		var wg sync.WaitGroup
		for i := 0; i < 3; i++ {
			click := interaction(3, userOK, map[string]interface{}{"custom_id": confirmID, "component_type": 2})
			wg.Add(1)
			go func() {
				defer wg.Done()
				if st, out := post(click, true, priv); st != http.StatusOK || out["type"] != float64(6) {
					t.Errorf("confirm click must return type 6, got (%d): %v", st, out)
				}
			}()
		}
		wg.Wait()

		where := "idempotency_key = 'run:discord:" + startID + "'"
		deadline := time.Now().Add(10 * time.Second)
		for h.queryD1Count("SELECT COUNT(*) FROM runs WHERE "+where) == 0 {
			if time.Now().After(deadline) {
				t.Fatalf("confirmed run never appeared in D1")
			}
			time.Sleep(150 * time.Millisecond)
		}
		time.Sleep(time.Second)
		if n := h.queryD1Count("SELECT COUNT(*) FROM runs WHERE " + where); n != 1 {
			t.Fatalf("I-19: three confirmations produced %d runs, want 1", n)
		}
		lineage := where +
			" AND depth = 0 AND parent_run_id IS NULL AND created_by_key_id = '" + ownerKeyID + "'" +
			" AND actor_profile = 'discord@" + userOK + "'" +
			` AND json_extract(labels_json, '$."ahub.source"') = 'discord'` +
			` AND json_extract(labels_json, '$."ahub.discord_app"') = '` + appID + `'`
		if n := h.queryD1Count("SELECT COUNT(*) FROM runs WHERE " + lineage); n != 1 {
			t.Fatalf("I-19: run lineage/labels mismatch (%s)", h.execD1SQL("SELECT depth, created_by_key_id, actor_profile, labels_json FROM runs WHERE "+where))
		}
		st, raw := h.doJSON(http.MethodGet, "/api/v1/runs?label="+runIDLabel, h.adminToken, nil)
		if st != http.StatusOK || !strings.Contains(string(raw), "ahub.discord_app") {
			t.Fatalf("label filter %s did not return the Discord run (%d): %s", runIDLabel, st, string(raw))
		}
	})

	t.Run("I20_CrossEntryDiscordCardSync", func(t *testing.T) {
		const discordChannelID = "300000000000000301"
		stCh, rawCh := h.doJSON(http.MethodPost, "/api/v1/notify-channels", h.adminToken, map[string]interface{}{
			"kind":              "discord",
			"discord_transport": "bot",
			"name":              "Substrate M1 Bot Card",
			"discord_app_id":    appID,
			"channel_id":        discordChannelID,
			"enabled":           true,
		})
		if stCh != http.StatusCreated {
			t.Fatalf("create Discord bot channel failed (%d): %s", stCh, string(rawCh))
		}
		var chEnv struct {
			Channel struct {
				ID string `json:"id"`
			} `json:"channel"`
		}
		_ = json.Unmarshal(rawCh, &chEnv)

		stRt, rawRt := h.doJSON(http.MethodPost, "/api/v1/notify-routes", h.adminToken, map[string]interface{}{
			"name":         "Substrate M1 native card rule",
			"node_id":      "macmini",
			"channel_kind": "discord",
			"channel_id":   chEnv.Channel.ID,
			"event_filter": []string{"native_interaction_needed"},
			"enabled":      true,
		})
		if stRt != http.StatusCreated {
			t.Fatalf("create Discord bot route failed (%d): %s", stRt, string(rawRt))
		}

		stEv, rawEv := h.doJSON(http.MethodPost, "/api/v1/nodes/macmini/native-events", macTok, map[string]interface{}{
			"event_id":          "sub_m1_discord_sync_1",
			"agent":             "claude",
			"event_kind":        "interaction_needed",
			"native_session_id": "sess_sub_m1_sync",
			"workdir":           filepath.Join(wsRoot, "proj-discord"),
			"title":             "Substrate M1 sync card",
			"summary":           "Waiting for confirmation before settlement",
			"source":            "claude-hook",
		})
		if stEv != http.StatusAccepted && stEv != http.StatusCreated && stEv != http.StatusOK {
			t.Fatalf("emit native event failed (%d): %s", stEv, string(rawEv))
		}
		var evEnv struct {
			Event struct {
				ID string `json:"id"`
			} `json:"event"`
		}
		_ = json.Unmarshal(rawEv, &evEnv)

		// Wait for delivery to complete and external_message_id to be recorded in D1
		var extMsgID string
		deadlineSend := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadlineSend) {
			out := strings.TrimSpace(h.execD1SQL(
				"SELECT external_message_id FROM notification_deliveries WHERE source_id = '" + evEnv.Event.ID + "' AND channel_id = '" + chEnv.Channel.ID + "' AND status = 'sent'",
			))
			if out != "" {
				extMsgID = out
				break
			}
			time.Sleep(150 * time.Millisecond)
		}
		if extMsgID == "" {
			t.Fatalf("M1 card delivery never recorded external_message_id in D1")
		}
		// Verify external_message_id is strictly hidden from REST
		stGetEv, rawGetEv := h.doJSON(http.MethodGet, "/api/v1/native-events/"+evEnv.Event.ID, h.adminToken, nil)
		if stGetEv != http.StatusOK || strings.Contains(string(rawGetEv), extMsgID) || strings.Contains(string(rawGetEv), "external_message_id") {
			t.Fatalf("M1 privacy violation: REST exposed external_message_id (%d): %s", stGetEv, string(rawGetEv))
		}

		// Settle via Web/API ack -> must trigger NOTIFY_QUEUE discord_card_sync PATCH /channels/:id/messages/:extMsgID
		stAck, rawAck := h.doJSON(http.MethodPost, "/api/v1/native-events/"+evEnv.Event.ID+"/ack", h.adminToken, map[string]string{
			"scope": "single",
		})
		if stAck != http.StatusOK {
			t.Fatalf("ack native event failed (%d): %s", stAck, string(rawAck))
		}

		wantPatchPath := "/channels/" + discordChannelID + "/messages/" + extMsgID
		var patchHit *discordHit
		deadlinePatch := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadlinePatch) {
			h.discord.mu.Lock()
			for i := range h.discord.hits {
				hit := &h.discord.hits[i]
				if hit.Method == http.MethodPatch && hit.Path == wantPatchPath {
					copyHit := *hit
					patchHit = &copyHit
					break
				}
			}
			h.discord.mu.Unlock()
			if patchHit != nil {
				break
			}
			time.Sleep(150 * time.Millisecond)
		}
		if patchHit == nil {
			t.Fatalf("M1: expected PATCH %s after API ack, never received", wantPatchPath)
		}
		if patchHit.Auth != "Bot "+botToken {
			t.Fatalf("M1: unexpected auth header on PATCH: %q", patchHit.Auth)
		}
		if ids := discordCustomIDs(patchHit.Body); len(ids) != 0 {
			t.Fatalf("M1: settled card must remove all action buttons, still had custom_ids=%v", ids)
		}
		// Assert Link button (style: 5) preserved
		linkCount := 0
		rows, _ := patchHit.Body["components"].([]interface{})
		for _, row := range rows {
			comps, _ := row.(map[string]interface{})["components"].([]interface{})
			for _, comp := range comps {
				cm, _ := comp.(map[string]interface{})
				if cm["type"] == float64(2) && cm["style"] == float64(5) {
					if u, ok := cm["url"].(string); ok && strings.Contains(u, evEnv.Event.ID) {
						linkCount++
					}
				}
			}
		}
		if linkCount != 1 {
			t.Fatalf("M1: expected exactly 1 deep-link Link button (style: 5) on settled card, got %d in %+v", linkCount, patchHit.Body)
		}
	})

	t.Run("I21_StaleCardZeroDuplicateSideEffects", func(t *testing.T) {
		// 1) Board question answered via REST first -> clicking Discord ans button settles stale card with zero duplicate answer rows.
		stTop, rawTop := h.doJSON(http.MethodPost, "/api/v1/board/topics", h.adminToken, map[string]interface{}{
			"channel": "proj/discord-i21",
			"title":   "I-21 Stale Question Check",
		})
		if stTop != http.StatusCreated && stTop != http.StatusOK {
			t.Fatalf("I-21 create board topic failed (%d): %s", stTop, string(rawTop))
		}
		var topEnv struct {
			Topic struct {
				ID string `json:"id"`
			} `json:"topic"`
		}
		_ = json.Unmarshal(rawTop, &topEnv)

		stQ, rawQ := h.doJSON(http.MethodPost, "/api/v1/board/topics/"+topEnv.Topic.ID+"/messages", h.adminToken, map[string]interface{}{
			"kind":             "question",
			"text_md":          "Proceed with migration?",
			"question_options": []string{"Approve", "Abort"},
		})
		if stQ != http.StatusCreated && stQ != http.StatusOK {
			t.Fatalf("I-21 post question failed (%d): %s", stQ, string(rawQ))
		}
		var qEnv struct {
			Message struct {
				ID string `json:"id"`
			} `json:"message"`
		}
		_ = json.Unmarshal(rawQ, &qEnv)

		stAns, rawAns := h.doJSON(http.MethodPost, "/api/v1/board/messages/"+qEnv.Message.ID+"/answer", h.adminToken, map[string]interface{}{
			"selected_option": "Approve",
		})
		if stAns != http.StatusOK {
			t.Fatalf("I-21 REST answer failed (%d): %s", stAns, string(rawAns))
		}

		staleAnsClick := interaction(3, userOK, map[string]interface{}{
			"custom_id":      "ahub:v1:ans:" + qEnv.Message.ID + ":0",
			"component_type": 2,
		})
		stClick, outClick := post(staleAnsClick, true, priv)
		if stClick != http.StatusOK || outClick["type"] != float64(6) {
			t.Fatalf("I-21 stale ans click must defer update (type 6), got (%d): %v", stClick, outClick)
		}
		ansEdit := h.discord.waitEdit(t, staleAnsClick["token"].(string), 10*time.Second)
		if content, _ := ansEdit["content"].(string); !strings.Contains(content, "已由其他入口处理") {
			t.Fatalf("I-21 stale ans edit must report handled elsewhere, got %+v", ansEdit)
		}
		if ids := discordCustomIDs(ansEdit); len(ids) != 0 {
			t.Fatalf("I-21 stale ans edit must remove action buttons, got %v", ids)
		}
		if n := h.queryD1Count("SELECT COUNT(*) FROM board_messages WHERE topic_id = '" + topEnv.Topic.ID + "' AND kind = 'answer'"); n != 1 {
			t.Fatalf("I-21 expected exactly 1 board answer row after stale Discord click, got %d", n)
		}

		// 2) Failed run retried via REST first -> clicking Discord rty button settles stale card without creating a second retry run.
		failRec := h.mustRunCLIJSON(`{"directives":[{"op":"exit","code":1}]}`,
			"run", "--node", "macmini", "--dir", "proj-discord", "--agent", "agy", "--wait", "0s", "-")
		deadlineFail := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadlineFail) {
			if h.queryD1Count("SELECT COUNT(*) FROM runs WHERE id = '"+failRec.ID+"' AND status = 'failed'") == 1 {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		stRty, rawRty := h.doJSON(http.MethodPost, "/api/v1/runs/"+failRec.ID+"/retry", h.adminToken, map[string]interface{}{})
		if stRty != http.StatusCreated && stRty != http.StatusAccepted && stRty != http.StatusOK {
			t.Fatalf("I-21 REST retry failed (%d): %s", stRty, string(rawRty))
		}

		staleRtyClick := interaction(3, userOK, map[string]interface{}{
			"custom_id":      "ahub:v1:rty:" + failRec.ID,
			"component_type": 2,
		})
		stRtyClick, outRtyClick := post(staleRtyClick, true, priv)
		if stRtyClick != http.StatusOK || outRtyClick["type"] != float64(6) {
			t.Fatalf("I-21 stale rty click must defer update (type 6), got (%d): %v", stRtyClick, outRtyClick)
		}
		rtyEdit := h.discord.waitEdit(t, staleRtyClick["token"].(string), 10*time.Second)
		if content, _ := rtyEdit["content"].(string); !strings.Contains(content, "已由其他入口处理") {
			t.Fatalf("I-21 stale rty edit must report handled elsewhere, got %+v", rtyEdit)
		}
		if ids := discordCustomIDs(rtyEdit); len(ids) != 0 {
			t.Fatalf("I-21 stale rty edit must remove action buttons, got %v", ids)
		}
		if n := h.queryD1Count("SELECT COUNT(*) FROM runs WHERE retry_of_run_id = '" + failRec.ID + "'"); n != 1 {
			t.Fatalf("I-21 expected exactly 1 replacement run after stale Discord retry, got %d", n)
		}

		// 3) Malformed custom_id (v2 prefix, out-of-bounds option index) returns ephemeral stale-card reply and zero writes.
		runsBefore := h.queryD1Count("SELECT COUNT(*) FROM runs")
		msgsBefore := h.queryD1Count("SELECT COUNT(*) FROM board_messages")
		for _, badCustomID := range []string{
			"ahub:v2:ans:" + qEnv.Message.ID + ":0",
			"ahub:v1:ans:" + qEnv.Message.ID + ":9",
		} {
			badClick := interaction(3, userOK, map[string]interface{}{
				"custom_id":      badCustomID,
				"component_type": 2,
			})
			stBad, outBad := post(badClick, true, priv)
			dataBad, _ := outBad["data"].(map[string]interface{})
			contentBad, _ := dataBad["content"].(string)
			if stBad != http.StatusOK || outBad["type"] != float64(4) || dataBad["flags"] != float64(64) || !strings.Contains(contentBad, "卡片已失效") {
				t.Fatalf("I-21 malformed custom_id %q must return ephemeral stale-card reply, got (%d): %v", badCustomID, stBad, outBad)
			}
		}
		if h.queryD1Count("SELECT COUNT(*) FROM runs") != runsBefore || h.queryD1Count("SELECT COUNT(*) FROM board_messages") != msgsBefore {
			t.Fatalf("I-21 malformed custom_id mutated D1 rows")
		}
	})
}
