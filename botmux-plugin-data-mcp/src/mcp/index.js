import { RESULT_TOOL_TIMEOUT_MS } from '../result-agent/execution-budget.js';
export default {transport:'stdio',protectedCapability:'data-mcp.lark-tools.v1',toolTimeoutMs:RESULT_TOOL_TIMEOUT_MS,command:['node','./mcp/server.js']};
