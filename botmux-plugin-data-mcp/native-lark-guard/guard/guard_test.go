package guard

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/larksuite/cli/extension/credential"
)

func controller(t *testing.T, decide func(frame) decision) *Provider {
	t.Helper()
	client, server := net.Pipe()
	t.Cleanup(func() { client.Close(); server.Close() })
	provider := &Provider{Connection: client, Nonce: strings.Repeat("a", 64), Deadline: time.Now().Add(10 * time.Second), command: "component/create"}
	go func() {
		reader := bufio.NewReader(server)
		for {
			header, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			length, err := strconv.Atoi(strings.TrimSpace(header))
			if err != nil || length > MaxFrame {
				return
			}
			payload := make([]byte, length)
			if _, err := io.ReadFull(reader, payload); err != nil {
				return
			}
			var value frame
			if json.Unmarshal(payload, &value) != nil {
				return
			}
			result := decide(value)
			result.Version = 1
			out, _ := json.Marshal(result)
			if _, err := server.Write(append(out, '\n')); err != nil {
				return
			}
		}
	}()
	return provider
}

func TestTransportCapturesActualBytesAndRestoresProviderResponse(t *testing.T) {
	requestBody := `{"resource":"component"}`
	responseBody := `{"code":0,"data":{"resource_id":"component-created"}}`
	var count int
	provider := controller(t, func(value frame) decision {
		count++
		if value.Nonce != strings.Repeat("a", 64) {
			t.Error("nonce not bound")
		}
		body, err := base64.StdEncoding.DecodeString(value.Body)
		if err != nil {
			t.Error(err)
		}
		switch value.Kind {
		case "begin":
			if string(body) != requestBody || value.Command != "component/create" || value.Method != "POST" {
				t.Error("intent changed")
			}
			return decision{Allowed: true, Capture: true}
		case "ack":
			if string(body) != responseBody || value.Status != 200 {
				t.Error("provider ACK changed")
			}
			return decision{Allowed: true}
		default:
			t.Error("unknown frame")
			return decision{}
		}
	})
	request, _ := http.NewRequest("POST", "https://example.invalid/component", strings.NewReader(requestBody))
	request.Header.Set("Authorization", "Bearer component-only-ticket")
	post, err := provider.PreRoundTripE(request)
	if err != nil {
		t.Fatal(err)
	}
	actual, _ := io.ReadAll(request.Body)
	if string(actual) != requestBody {
		t.Fatal("request body was consumed by guard")
	}
	replay, err := request.GetBody()
	if err != nil {
		t.Fatal(err)
	}
	actual, _ = io.ReadAll(replay)
	if string(actual) != requestBody {
		t.Fatal("request replay body differs")
	}
	response := &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(responseBody))}
	post(response, nil)
	actual, err = io.ReadAll(response.Body)
	if err != nil || string(actual) != responseBody {
		t.Fatal("response lost or changed")
	}
	if count != 2 {
		t.Fatal("expected exactly one begin and one ACK")
	}
}

func TestDeniedIntentNeverReachesHTTPChain(t *testing.T) {
	provider := controller(t, func(frame) decision { return decision{} })
	request, _ := http.NewRequest("POST", "https://example.invalid/component", bytes.NewReader(nil))
	post, err := provider.PreRoundTripE(request)
	if err == nil || post != nil {
		t.Fatal("denied request became dispatchable")
	}
}

func TestAckNotCommittedStopsCLIConsumption(t *testing.T) {
	provider := controller(t, func(value frame) decision { return decision{Allowed: value.Kind == "begin", Capture: true} })
	request, _ := http.NewRequest("POST", "https://example.invalid/component", nil)
	post, err := provider.PreRoundTripE(request)
	if err != nil {
		t.Fatal(err)
	}
	response := &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"code":0}`))}
	post(response, nil)
	if _, err := io.ReadAll(response.Body); err == nil {
		t.Fatal("uncommitted ACK looked successful to CLI")
	}
}

func TestNoControllerNoAuthorityAndDeadline(t *testing.T) {
	request, _ := http.NewRequest("GET", "https://example.invalid/component", nil)
	for _, provider := range []*Provider{{command: "component/read", Deadline: time.Now().Add(time.Second)},
		{command: "component/read", Deadline: time.Now().Add(-time.Second)}} {
		if _, err := provider.PreRoundTripE(request); err == nil {
			t.Fatal("missing host authority was accepted")
		}
	}
	provider := controller(t, func(frame) decision { return decision{Allowed: true} })
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := provider.PreRoundTripE(request.WithContext(ctx)); err == nil {
		t.Fatal("canceled request was accepted")
	}
}

func TestScopedEnvironmentUsesOnlyParentUserSnapshot(t *testing.T) {
	t.Setenv("LARKSUITE_CLI_APP_ID", "cli_component")
	t.Setenv("LARKSUITE_CLI_USER_ACCESS_TOKEN", "component-only-ticket")
	t.Setenv("LARKSUITE_CLI_APP_SECRET", "component-unused-secret")
	t.Setenv("DATA_MCP_TOOL_SCOPE_SNAPSHOT", `["component:resource:create"]`)
	provider := &ScopedEnvironment{}
	account, err := provider.ResolveAccount(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if account.AppSecret != "" || account.SupportedIdentities != credential.SupportsUser {
		t.Fatal("user-only account widened")
	}
	value, err := provider.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeUAT})
	if err != nil || value.Value != "component-only-ticket" || value.Scopes != "component:resource:create" {
		t.Fatal("scope/token drift")
	}
	for _, request := range []credential.TokenSpec{{AppID: "cli_foreign", Type: credential.TokenTypeUAT}, {AppID: "cli_component", Type: credential.TokenTypeTAT}} {
		if _, err := provider.ResolveToken(context.Background(), request); err == nil {
			t.Fatal("foreign/bot credential was accepted")
		}
	}
	for _, snapshot := range []string{"", "null", "[]", `["bad scope"]`} {
		t.Setenv("DATA_MCP_TOOL_SCOPE_SNAPSHOT", snapshot)
		if _, err := provider.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeUAT}); err == nil {
			t.Fatal("missing/malformed scopes bypassed preflight")
		}
	}
}
