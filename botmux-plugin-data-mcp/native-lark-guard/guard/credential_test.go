package guard

import (
	"context"
	"github.com/larksuite/cli/extension/credential"
	"testing"
)

func TestHostSelectedBotNeverUsesPersonalToken(t *testing.T) {
	t.Setenv("LARKSUITE_CLI_APP_ID", "cli_component")
	t.Setenv("LARKSUITE_CLI_APP_SECRET", "component-secret-must-not-be-exported")
	t.Setenv("LARKSUITE_CLI_USER_ACCESS_TOKEN", "component-person")
	t.Setenv("LARKSUITE_CLI_TENANT_ACCESS_TOKEN", "component-bot")
	t.Setenv("DATA_MCP_TOOL_IDENTITY", "bot")
	p := &ScopedEnvironment{}
	account, err := p.ResolveAccount(context.Background())
	if err != nil || account.DefaultAs != credential.IdentityBot || account.AppSecret != "" || account.SupportedIdentities != credential.SupportsBot {
		t.Fatalf("wrong bot identity: %v", err)
	}
	token, err := p.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeTAT})
	if err != nil || token.Value != "component-bot" || token.Scopes != "" {
		t.Fatalf("bot lease not exact: %v", err)
	}
	if _, err = p.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeUAT}); err == nil {
		t.Fatal("personal token fallback admitted")
	}
	if _, err = p.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_foreign", Type: credential.TokenTypeTAT}); err == nil {
		t.Fatal("foreign app admitted")
	}
	t.Setenv("LARKSUITE_CLI_TENANT_ACCESS_TOKEN", "")
	if _, err = p.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeTAT}); err == nil {
		t.Fatal("missing bot token fell back")
	}
}

func TestUserScopeSnapshotDoesNotComeFromBot(t *testing.T) {
	t.Setenv("LARKSUITE_CLI_APP_ID", "cli_component")
	t.Setenv("LARKSUITE_CLI_USER_ACCESS_TOKEN", "component-person")
	t.Setenv("LARKSUITE_CLI_TENANT_ACCESS_TOKEN", "component-bot")
	t.Setenv("DATA_MCP_TOOL_IDENTITY", "user")
	t.Setenv("DATA_MCP_TOOL_SCOPE_SNAPSHOT", "[]")
	p := &ScopedEnvironment{}
	if _, err := p.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeUAT}); err == nil {
		t.Fatal("missing user scope snapshot admitted")
	}
	t.Setenv("DATA_MCP_TOOL_SCOPE_SNAPSHOT", `["component:read"]`)
	token, err := p.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeUAT})
	if err != nil || token.Value != "component-person" || token.Scopes != "component:read" {
		t.Fatalf("user scope mismatch: %v", err)
	}
	if _, err = p.ResolveToken(context.Background(), credential.TokenSpec{AppID: "cli_component", Type: credential.TokenTypeTAT}); err == nil {
		t.Fatal("tenant fallback admitted")
	}
}
