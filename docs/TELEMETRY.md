# Usage Telemetry

The remote MCP server (the Cloudflare Worker) can record one row per JSON-RPC message it receives on `POST /mcp`. Rows go to a D1 database bound as `USAGE_DB`. The code is in `src/worker/telemetry.ts`; the table is defined in `migrations/0001_mcp_events.sql`.

Telemetry is optional and best effort:

- If the `USAGE_DB` binding is missing, nothing is recorded and the Worker behaves as before.
- If a write fails, the Worker logs a `telemetry: write failed` warning and the response is not affected.
- Rows are written with `ctx.waitUntil` after the response has been sent, so telemetry never delays a response.
- The CLI and the local stdio server (`bin/mcp.ts`) record nothing.

## What is recorded

Table `mcp_events`, one row per JSON-RPC message in a `POST /mcp` body (a batch gives one row per message, up to 50 rows; later messages in the batch are served but not recorded):

| Column | Meaning |
|---|---|
| `ts`, `day` | Time the request arrived (ISO 8601 UTC) and its date (`YYYY-MM-DD`) |
| `rpc_method` | JSON-RPC method: `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, `ping`, ... |
| `tool` | Tool name, for `tools/call` only |
| `ok` | For `tools/call`: 1 on success, 0 on error. NULL for other methods |
| `error` | First 200 characters of the error text, for example `Corpus API error (502)` |
| `duration_ms` | How long the tool handler ran |
| `result_chars` | Length of the text the tool returned |
| `client_name`, `client_version` | From `clientInfo` in `initialize` |
| `protocol_version` | From `initialize`, or from the `Mcp-Protocol-Version` header |
| `user_agent` | First 150 characters of the `User-Agent` header |
| `country` | Two-letter country code from Cloudflare (`request.cf.country`) |
| `ip_hash` | First 16 hex characters of HMAC-SHA256 of the client IP, keyed with `TELEMETRY_SALT`. NULL when the salt is not set |
| `args_meta` | Tool arguments, with search text and long strings removed (see below) |
| `query_text` | The tool's `query` argument. Only when `LOG_QUERY_TEXT` is `"true"`; NULL otherwise. First 500 characters |

`rpc_method`, `tool`, `client_name`, `client_version` and `protocol_version` are cut to 100 characters.

`args_meta` keeps structured arguments such as `corpus`, `limit`, dates, `classification`, `fts_mode` and document ids. It removes the free-text fields `query`, `name` and `title`, and any string longer than 64 characters, and stores only their length. Other short strings are stored as typed. That includes the `from`, `to` and `location` filters of `frus_search`, which can hold names of people and places. Example: `{"query_len":31,"corpus":"cia","limit":10}`. A query given as an array of strings becomes `query_len` (total characters) and `query_count`. If the result is longer than 1,000 characters, only its size is stored, as `{"args_meta_len":N}`.

A `tools/call` that the MCP SDK rejects before the tool handler runs (unknown tool name, or arguments that fail the tool's schema) is recorded with `ok = 0` and the error `Rejected before the tool handler ran (unknown tool or invalid arguments)`.

## Search text

The hosted server stores search text. `LOG_QUERY_TEXT` has been `"true"` in `wrangler.jsonc` since 2026-12-12, by the owner's decision. To stop, set it to `"false"` or remove it, then redeploy.

The code itself stores no search text unless that variable is `"true"`. If you host your own server from this repo, `wrangler.jsonc` turns it on, so decide first whether you want it.

## What is not recorded

- No raw IP address. Only the salted hash is stored, and only when `TELEMETRY_SALT` is set.
- No tool results and no document text.
- No `GET`, `DELETE` or `OPTIONS` requests. `GET /mcp` and `DELETE /mcp` get a 405 and no row; Workers Logs (`observability` in `wrangler.jsonc`) still shows them.
- No requests that the MCP transport rejects (HTTP 4xx, for example a body that is not valid JSON or a missing `Accept` header), and no requests that fail client auth.

## Setup

The hosted server is already set up. To set up your own:

1. Create the database and put its id in `wrangler.jsonc`, as `database_id` under `d1_databases`. The id there now belongs to the hosted server:

   ```bash
   npx wrangler d1 create history-lab-mcp-usage
   ```

2. Apply the migration to the remote database:

   ```bash
   npx wrangler d1 migrations apply history-lab-mcp-usage --remote
   ```

3. Set the salt for `ip_hash`. Use a long random value and keep it secret; anyone with the salt can test whether a given IP made a request. Changing the salt changes every hash from that point on, so distinct-user counts do not carry across a change.

   ```bash
   openssl rand -hex 32 | npx wrangler secret put TELEMETRY_SALT
   ```

4. Deploy:

   ```bash
   npx wrangler deploy
   ```

## Corpus tools switch

`CORPUS_TOOLS` in `wrangler.jsonc` controls the 7 tools that need the Corpus API at `api.foiarchive.org` (corpus_search, frus_search, list_corpora, entity_lookup, entity_documents, browse_topics, archive_stats). With `"off"` they are not offered, and `get_document` accepts only `r2_key`. Set it to `"on"` and redeploy when the API is back.

### Local development

```bash
npx wrangler d1 migrations apply history-lab-mcp-usage --local
npx wrangler dev --local --var TELEMETRY_SALT:local-test-salt
```

## Queries

Run a query against the production database with:

```bash
npx wrangler d1 execute history-lab-mcp-usage --remote --command "<SQL>"
```

Requests per day, by method:

```sql
SELECT day, rpc_method, COUNT(*) AS n
FROM mcp_events
GROUP BY day, rpc_method
ORDER BY day DESC, n DESC;
```

Tool calls per day, by tool:

```sql
SELECT day, tool, COUNT(*) AS calls
FROM mcp_events
WHERE rpc_method = 'tools/call'
GROUP BY day, tool
ORDER BY day DESC, calls DESC;
```

Success rate and speed by tool, last 30 days:

```sql
SELECT tool,
       COUNT(*) AS calls,
       ROUND(100.0 * SUM(ok) / COUNT(*), 1) AS success_pct,
       ROUND(AVG(duration_ms)) AS avg_ms,
       MAX(duration_ms) AS max_ms
FROM mcp_events
WHERE rpc_method = 'tools/call' AND day >= date('now', '-30 days')
GROUP BY tool
ORDER BY calls DESC;
```

Distinct users (distinct `ip_hash`) per day and per month:

```sql
SELECT day, COUNT(DISTINCT ip_hash) AS users
FROM mcp_events
GROUP BY day
ORDER BY day DESC;

SELECT substr(day, 1, 7) AS month, COUNT(DISTINCT ip_hash) AS users
FROM mcp_events
GROUP BY month
ORDER BY month DESC;
```

Clients, by distinct users:

```sql
SELECT client_name, client_version,
       COUNT(DISTINCT ip_hash) AS users,
       COUNT(*) AS sessions
FROM mcp_events
WHERE rpc_method = 'initialize'
GROUP BY client_name, client_version
ORDER BY users DESC;
```

Countries:

```sql
SELECT country,
       COUNT(DISTINCT ip_hash) AS users,
       SUM(rpc_method = 'tools/call') AS tool_calls
FROM mcp_events
GROUP BY country
ORDER BY users DESC;
```

Top errors, last 7 days:

```sql
SELECT tool, error, COUNT(*) AS n
FROM mcp_events
WHERE ok = 0 AND day >= date('now', '-7 days')
GROUP BY tool, error
ORDER BY n DESC
LIMIT 20;
```

Which corpora people search (from `args_meta`):

```sql
SELECT json_extract(args_meta, '$.corpus') AS corpus, COUNT(*) AS calls
FROM mcp_events
WHERE tool IN ('corpus_search', 'browse_topics')
GROUP BY corpus
ORDER BY calls DESC;
```
