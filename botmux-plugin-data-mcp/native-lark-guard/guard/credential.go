package guard

import (
	"context"
	"encoding/json"
	"github.com/larksuite/cli/extension/credential"
	"github.com/larksuite/cli/extension/credential/env"
	"os"
	"regexp"
	"strings"
)

// Explicit host-selected identity; never fall back between UAT and TAT. The
// existing env provider consumes only the private parent's short-lived token.
type ScopedEnvironment struct{}

func (*ScopedEnvironment) Name() string  { return "protected-lease" }
func (*ScopedEnvironment) Priority() int { return 0 }
func (*ScopedEnvironment) ResolveAccount(ctx context.Context) (*credential.Account, error) {
	value, err := (&env.Provider{}).ResolveAccount(ctx)
	if err != nil || value == nil {
		return nil, &credential.BlockError{Provider: "protected-lease", Reason: "protected_tool_identity_required"}
	}
	value.AppSecret = ""
	switch os.Getenv("DATA_MCP_TOOL_IDENTITY") {
	case "", "user":
		value.DefaultAs = credential.IdentityUser
		value.SupportedIdentities = credential.SupportsUser
	case "bot":
		value.DefaultAs = credential.IdentityBot
		value.SupportedIdentities = credential.SupportsBot
	default:
		return nil, &credential.BlockError{Provider: "protected-lease", Reason: "protected_tool_identity_required"}
	}
	return value, nil
}
func (*ScopedEnvironment) ResolveToken(ctx context.Context, request credential.TokenSpec) (*credential.Token, error) {
	deny := &credential.BlockError{Provider: "protected-lease", Reason: "protected_tool_scope_snapshot_required"}
	bot := os.Getenv("DATA_MCP_TOOL_IDENTITY") == "bot"
	expected := credential.TokenTypeUAT
	if bot {
		expected = credential.TokenTypeTAT
	}
	if request.Type != expected || request.AppID != os.Getenv("LARKSUITE_CLI_APP_ID") {
		return nil, deny
	}
	var scopes []string
	if !bot {
		if json.Unmarshal([]byte(os.Getenv("DATA_MCP_TOOL_SCOPE_SNAPSHOT")), &scopes) != nil || len(scopes) == 0 || len(scopes) > 1024 {
			return nil, deny
		}
		valid := regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,200}$`)
		for _, scope := range scopes {
			if !valid.MatchString(scope) {
				return nil, deny
			}
		}
	}
	value, err := (&env.Provider{}).ResolveToken(ctx, request)
	if err != nil || value == nil || value.Value == "" {
		return nil, deny
	}
	// TAT has no per-person OAuth scope snapshot. Keep the official CLI's
	// provider-side application permission checks; never invent granted scopes.
	if !bot {
		value.Scopes = strings.Join(scopes, " ")
	}
	return value, nil
}
