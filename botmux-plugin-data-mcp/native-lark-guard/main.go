package main

import (
	"github.com/larksuite/cli/cmd"
	"github.com/larksuite/cli/extension/credential"
	"github.com/larksuite/cli/extension/platform"
	"github.com/larksuite/cli/extension/transport"
	"ksher.local/data-mcp/native-lark-guard/guard"
	"os"
)

func main() {
	provider, err := guard.FromEnvironment()
	if err != nil {
		os.Stderr.WriteString("protected_tool_guard_configuration_required\n")
		os.Exit(77)
	}
	transport.Register(provider)
	credential.Register(&guard.ScopedEnvironment{})
	platform.Register(platform.NewPlugin("protected-operations", "1.0.0").Observer(platform.Before, "command", platform.All(), provider.ObserveCommand).FailClosed().MustBuild())
	os.Exit(cmd.Execute())
}
