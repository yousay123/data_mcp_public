// Package guard uses the CLI's official abortable Transport extension. It
// never receives a model's permission claim or writes an authorization file.
package guard

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/larksuite/cli/extension/platform"
	"github.com/larksuite/cli/extension/transport"
)

const MaxBody = 8 * 1024 * 1024
const MaxFrame = 12 * 1024 * 1024

var denied = errors.New("protected_tool_guard_denied")
var uncertain = errors.New("protected_tool_outcome_unknown")

type Provider struct {
	Connection net.Conn
	Nonce      string
	Deadline   time.Time
	mu         sync.RWMutex
	exchangeMu sync.Mutex
	reader     *bufio.Reader
	command    string
}

type frame struct {
	Version int    `json:"version"`
	Nonce   string `json:"nonce"`
	Kind    string `json:"kind"`
	CallID  string `json:"callId"`
	Command string `json:"command,omitempty"`
	Method  string `json:"method,omitempty"`
	URL     string `json:"url,omitempty"`
	Body    string `json:"body,omitempty"`
	Status  int    `json:"status,omitempty"`
	Failed  bool   `json:"failed,omitempty"`
}
type decision struct {
	Version int  `json:"version"`
	Allowed bool `json:"allowed"`
	Capture bool `json:"capture"`
}

func FromEnvironment() (*Provider, error) {
	nonce := os.Getenv("DATA_MCP_TOOL_CONTROL_NONCE")
	deadline, err := strconv.ParseInt(os.Getenv("DATA_MCP_TOOL_CONTROL_DEADLINE"), 10, 64)
	if err != nil || os.Getenv("DATA_MCP_TOOL_CONTROL_FD") != "3" || len(nonce) != 64 {
		return nil, denied
	}
	if _, err := hex.DecodeString(nonce); err != nil {
		return nil, denied
	}
	file := os.NewFile(3, "protected-tool-control")
	if file == nil {
		return nil, denied
	}
	connection, err := net.FileConn(file)
	file.Close()
	if err != nil {
		return nil, denied
	}
	provider := &Provider{Connection: connection, Nonce: nonce, Deadline: time.UnixMilli(deadline)}
	if !time.Now().Before(provider.Deadline) {
		return nil, denied
	}
	return provider, nil
}

func (p *Provider) Name() string                                             { return "protected-operations" }
func (p *Provider) ResolveInterceptor(context.Context) transport.Interceptor { return p }
func (p *Provider) ObserveCommand(_ context.Context, invocation platform.Invocation) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.command = invocation.Cmd().Path()
}
func (p *Provider) PreRoundTrip(*http.Request) func(*http.Response, error) { return nil }

// One local request, no automatic retry. If the controller committed an intent
// but its reply was lost, the actual HTTP write must never be attempted.
func (p *Provider) exchange(ctx context.Context, value frame) (decision, error) {
	p.exchangeMu.Lock()
	defer p.exchangeMu.Unlock()
	var answer decision
	if ctx.Err() != nil {
		return answer, denied
	}
	value.Version, value.Nonce = 1, p.Nonce
	payload, err := json.Marshal(value)
	if err != nil || len(payload) > MaxFrame {
		return answer, denied
	}
	deadline := p.Deadline
	if other, ok := ctx.Deadline(); ok && other.Before(deadline) {
		deadline = other
	}
	if !time.Now().Before(deadline) {
		return answer, denied
	}
	connection := p.Connection
	if connection == nil {
		return answer, denied
	}
	connection.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { connection.Close() })
	defer stop()
	if _, err = fmt.Fprintf(connection, "%d\n", len(payload)); err != nil {
		return answer, denied
	}
	if _, err = io.Copy(connection, bytes.NewReader(payload)); err != nil {
		return answer, denied
	}
	// Responses contain fixed decisions only, never credentials or data.
	if p.reader == nil {
		p.reader = bufio.NewReaderSize(connection, 1024)
	}
	line, err := p.reader.ReadSlice('\n')
	if err != nil {
		return answer, denied
	}
	decoder := json.NewDecoder(bytes.NewReader(line))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&answer); err != nil || answer.Version != 1 || !answer.Allowed {
		return answer, denied
	}
	if err = decoder.Decode(new(any)); err != io.EOF {
		return decision{}, denied
	}
	return answer, nil
}

func (p *Provider) PreRoundTripE(request *http.Request) (func(*http.Response, error), error) {
	p.mu.RLock()
	command := p.command
	p.mu.RUnlock()
	if command == "" || request.URL == nil || request.URL.User != nil || !time.Now().Before(p.Deadline) {
		return nil, denied
	}
	var body []byte
	var err error
	if request.Body != nil {
		body, err = io.ReadAll(io.LimitReader(request.Body, MaxBody+1))
		request.Body.Close()
		if err != nil || len(body) > MaxBody {
			return nil, denied
		}
		// Preserve the exact bytes consumed by the real CLI transport chain.
		request.Body = io.NopCloser(bytes.NewReader(body))
		request.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
	}
	id := make([]byte, 24)
	if _, err := rand.Read(id); err != nil {
		return nil, denied
	}
	callID := hex.EncodeToString(id)
	answer, err := p.exchange(request.Context(), frame{Kind: "begin", CallID: callID, Command: command,
		Method: request.Method, URL: request.URL.String(), Body: base64.StdEncoding.EncodeToString(body)})
	if err != nil {
		return nil, denied
	}
	return func(response *http.Response, transportError error) {
		ack := frame{Kind: "ack", CallID: callID, Failed: transportError != nil}
		if response != nil {
			ack.Status = response.StatusCode
		}
		if answer.Capture && response != nil && response.Body != nil {
			original := response.Body
			data, readError := io.ReadAll(io.LimitReader(original, MaxBody+1))
			original.Close()
			if readError != nil || len(data) > MaxBody {
				ack.Failed = true
			} else {
				ack.Body = base64.StdEncoding.EncodeToString(data)
				response.Body = io.NopCloser(bytes.NewReader(data))
			}
		}
		_, err := p.exchange(request.Context(), ack)
		if (err != nil || ack.Failed) && response != nil {
			if response.Body != nil {
				response.Body.Close()
			}
			response.Body = io.NopCloser(errorReader{})
		}
	}, nil
}

type errorReader struct{}

func (errorReader) Read([]byte) (int, error) { return 0, uncertain }
