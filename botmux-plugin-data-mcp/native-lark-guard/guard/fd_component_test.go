package guard

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
)

// Invoked only as an isolated test binary by the Node handoff regression.
// The HTTP chain is a fake tool: no HTTP client/network call exists here.
func TestFDComponentHelper(t *testing.T) {
	if os.Getenv("DATA_MCP_COMPONENT_HELPER") != "1" {
		t.Skip("separate component process only")
	}
	provider, err := FromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	provider.command = "base/+base-create"
	request, _ := http.NewRequest("POST", "https://open.feishu.cn/open-apis/base/v3/bases", strings.NewReader(`{}`))
	post, err := provider.PreRoundTripE(request)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("component-dispatched", []byte("one"), 0o600); err != nil {
		t.Fatal(err)
	}
	response := &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"code":0,"data":{"app_token":"app_component"}}`))}
	post(response, nil)
	bytes, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Println(string(bytes))
}
