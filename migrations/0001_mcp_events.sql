-- One row per JSON-RPC message received by POST /mcp. See docs/TELEMETRY.md.
CREATE TABLE IF NOT EXISTS mcp_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  day TEXT NOT NULL,
  rpc_method TEXT NOT NULL,
  tool TEXT,
  ok INTEGER,
  error TEXT,
  duration_ms INTEGER,
  result_chars INTEGER,
  client_name TEXT,
  client_version TEXT,
  protocol_version TEXT,
  user_agent TEXT,
  country TEXT,
  ip_hash TEXT,
  args_meta TEXT,
  query_text TEXT
);

CREATE INDEX IF NOT EXISTS idx_mcp_events_day ON mcp_events (day);
CREATE INDEX IF NOT EXISTS idx_mcp_events_method_tool ON mcp_events (rpc_method, tool);
CREATE INDEX IF NOT EXISTS idx_mcp_events_ip_hash ON mcp_events (ip_hash);
