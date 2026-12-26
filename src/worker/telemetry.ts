import type { ServerHooks, ToolCallInfo } from '../mcp/server.js'

// Usage telemetry for the Worker: one D1 row per JSON-RPC message received by POST /mcp.
// Telemetry is best effort. It never changes a response and never delays one:
// rows are written with ctx.waitUntil after the response body has been sent.

/** The parts of a D1Database binding this file uses. */
export interface UsageDb {
  prepare(query: string): { bind(...values: unknown[]): unknown }
  batch(statements: unknown[]): Promise<unknown>
}

export interface TelemetryEnv {
  USAGE_DB?: UsageDb
  TELEMETRY_SALT?: string
  LOG_QUERY_TEXT?: string
}

interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void
}

export interface EventRow {
  ts: string
  day: string
  rpc_method: string
  tool: string | null
  ok: number | null
  error: string | null
  duration_ms: number | null
  result_chars: number | null
  client_name: string | null
  client_version: string | null
  protocol_version: string | null
  user_agent: string | null
  country: string | null
  ip_hash: string | null
  args_meta: string | null
  query_text: string | null
}

export interface RequestMeta {
  ts: string
  userAgent: string | null
  country: string | null
  protocolHeader: string | null
  ipHash: string | null
  logQueryText: boolean
}

const FREE_TEXT_KEYS = new Set(['query', 'name', 'title'])
const MAX_KEPT_STRING = 64
const MAX_ERROR = 200
const MAX_USER_AGENT = 150
const MAX_QUERY_TEXT = 500
// Clients choose these values, and the server is public, so every stored field has a limit
const MAX_LABEL = 100
const MAX_ARGS_META = 1000
/** Most rows one POST can write. Further messages in the batch are served but not recorded. */
export const MAX_ROWS_PER_REQUEST = 50
const MAX_WAIT_MS = 25_000

// Error text for a tools/call whose handler never ran. The SDK rejects unknown tools and
// arguments that fail the schema before the handler, and returns an isError result.
export const REJECTED_BEFORE_HANDLER = 'Rejected before the tool handler ran (unknown tool or invalid arguments)'

const COLUMNS = [
  'ts', 'day', 'rpc_method', 'tool', 'ok', 'error', 'duration_ms', 'result_chars',
  'client_name', 'client_version', 'protocol_version', 'user_agent', 'country',
  'ip_hash', 'args_meta', 'query_text',
] as const

const INSERT_SQL = `INSERT INTO mcp_events (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`

function cap(value: string | null | undefined, max: number): string | null {
  return value == null ? null : value.slice(0, max)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/**
 * JSON of tool arguments with free text removed. `query`, `name`, `title` and any string
 * longer than 64 chars are replaced by `<key>_len` (and `<key>_count` for string arrays).
 * Returns null when there are no arguments. If the result is over MAX_ARGS_META chars, only
 * its size is kept, as `args_meta_len`, so the column always holds valid JSON.
 */
export function sanitizeArgs(args: unknown): string | null {
  if (!isRecord(args)) return null
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string') {
      if (FREE_TEXT_KEYS.has(key) || value.length > MAX_KEPT_STRING) {
        out[`${key}_len`] = value.length
      } else {
        out[key] = value
      }
    } else if (Array.isArray(value) && value.every(v => typeof v === 'string')) {
      const strings = value as string[]
      if (FREE_TEXT_KEYS.has(key) || strings.some(s => s.length > MAX_KEPT_STRING)) {
        out[`${key}_len`] = strings.reduce((n, s) => n + s.length, 0)
        out[`${key}_count`] = strings.length
      } else {
        out[key] = strings
      }
    } else if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
    } else {
      // Objects and mixed arrays: no tool takes these today, so keep only their size
      out[`${key}_len`] = JSON.stringify(value)?.length ?? 0
    }
  }
  if (Object.keys(out).length === 0) return null
  const json = JSON.stringify(out)
  return json.length > MAX_ARGS_META ? JSON.stringify({ args_meta_len: json.length }) : json
}

function queryText(args: unknown): string | null {
  if (!isRecord(args)) return null
  const query = args.query
  if (typeof query === 'string') return cap(query, MAX_QUERY_TEXT)
  if (Array.isArray(query)) return cap(JSON.stringify(query), MAX_QUERY_TEXT)
  return null
}

/**
 * Rows for a parsed POST body (one message or a batch). Messages without a `method`
 * (JSON-RPC responses) are skipped. Each tools/call is matched by tool name to the
 * first unused entry in toolCalls. Stops after MAX_ROWS_PER_REQUEST rows.
 */
export function buildRows(body: unknown, meta: RequestMeta, toolCalls: ToolCallInfo[]): EventRow[] {
  const messages = Array.isArray(body) ? body : [body]
  const unused = [...toolCalls]
  const rows: EventRow[] = []

  for (const message of messages) {
    if (rows.length >= MAX_ROWS_PER_REQUEST) break
    if (!isRecord(message) || typeof message.method !== 'string') continue
    const params = isRecord(message.params) ? message.params : {}

    const row: EventRow = {
      ts: meta.ts,
      day: meta.ts.slice(0, 10),
      rpc_method: message.method.slice(0, MAX_LABEL),
      tool: null,
      ok: null,
      error: null,
      duration_ms: null,
      result_chars: null,
      client_name: null,
      client_version: null,
      protocol_version: cap(meta.protocolHeader, MAX_LABEL),
      user_agent: cap(meta.userAgent, MAX_USER_AGENT),
      country: meta.country,
      ip_hash: meta.ipHash,
      args_meta: null,
      query_text: null,
    }

    if (message.method === 'initialize') {
      const clientInfo = isRecord(params.clientInfo) ? params.clientInfo : {}
      row.client_name = cap(str(clientInfo.name), MAX_LABEL)
      row.client_version = cap(str(clientInfo.version), MAX_LABEL)
      row.protocol_version = cap(str(params.protocolVersion) ?? meta.protocolHeader, MAX_LABEL)
    }

    if (message.method === 'tools/call') {
      const toolName = str(params.name)
      row.tool = cap(toolName, MAX_LABEL)
      row.args_meta = sanitizeArgs(params.arguments)
      if (meta.logQueryText) row.query_text = queryText(params.arguments)

      const index = unused.findIndex(call => call.tool === toolName)
      if (index >= 0) {
        const call = unused.splice(index, 1)[0]
        row.ok = call.ok ? 1 : 0
        row.error = cap(call.error, MAX_ERROR)
        row.duration_ms = call.durationMs
        row.result_chars = call.resultChars
      } else {
        row.ok = 0
        row.error = REJECTED_BEFORE_HANDLER
      }
    }

    rows.push(row)
  }
  return rows
}

/** First 16 hex chars of HMAC-SHA256(salt, ip). Null when either is missing. */
export async function hashIp(ip: string | null, salt: string | undefined): Promise<string | null> {
  if (!ip || !salt) return null
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(ip)))
  return Array.from(signature.slice(0, 8), b => b.toString(16).padStart(2, '0')).join('')
}

async function writeRows(db: UsageDb, rows: EventRow[]): Promise<void> {
  if (rows.length === 0) return
  await db.batch(rows.map(row => db.prepare(INSERT_SQL).bind(...COLUMNS.map(c => row[c]))))
}

/**
 * Collects telemetry for one POST /mcp request. Create it with start() before the
 * transport runs; pass `hooks` to createServer; pass the response through finish().
 */
export class UsageRecorder {
  readonly hooks: ServerHooks
  private readonly toolCalls: ToolCallInfo[] = []
  private readonly expectedToolCalls: number
  private allToolCallsReported: () => void = () => {}
  private readonly toolCallsDone: Promise<void>

  private constructor(
    private readonly db: UsageDb,
    private readonly env: TelemetryEnv,
    private readonly request: Request,
    private readonly body: unknown,
    private readonly ts: string,
  ) {
    const messages = Array.isArray(body) ? body : [body]
    this.expectedToolCalls = messages.filter(m => isRecord(m) && m.method === 'tools/call').length
    this.toolCallsDone = new Promise(resolve => { this.allToolCallsReported = resolve })
    if (this.expectedToolCalls === 0) this.allToolCallsReported()
    this.hooks = {
      onToolCall: info => {
        this.toolCalls.push(info)
        if (this.toolCalls.length >= this.expectedToolCalls) this.allToolCallsReported()
      },
    }
  }

  /** Null when telemetry is off (no USAGE_DB) or the body is not valid JSON. */
  static async start(request: Request, env: TelemetryEnv): Promise<UsageRecorder | null> {
    if (!env.USAGE_DB) return null
    try {
      const body: unknown = await request.clone().json()
      return new UsageRecorder(env.USAGE_DB, env, request, body, new Date().toISOString())
    } catch {
      return null
    }
  }

  /**
   * Returns the response body to send. Rows are written in ctx.waitUntil once the body
   * has finished streaming (the tool handlers have run by then), once every tools/call
   * has been reported, or after MAX_WAIT_MS, whichever comes first.
   */
  finish(response: Response, ctx: WaitUntil): ReadableStream<Uint8Array> | null {
    const body = response.body
    try {
      // Rejected requests (4xx/5xx from the transport) are not recorded
      if (response.status >= 400) return body
      if (!body) {
        ctx.waitUntil(this.write(Promise.resolve()))
        return body
      }
      let streamEnded: () => void = () => {}
      const ended = new Promise<void>(resolve => { streamEnded = resolve })
      const tracked = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ flush: () => streamEnded() }))
      ctx.waitUntil(this.write(Promise.race([ended, this.toolCallsDone])))
      return tracked
    } catch (e) {
      console.warn('telemetry: could not observe response', e)
      return body
    }
  }

  private async write(ready: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([ready, new Promise<void>(resolve => { timer = setTimeout(resolve, MAX_WAIT_MS) })])
      const headers = this.request.headers
      const cf = (this.request as { cf?: { country?: string } }).cf
      const meta: RequestMeta = {
        ts: this.ts,
        userAgent: headers.get('User-Agent'),
        country: cf?.country ?? null,
        protocolHeader: headers.get('Mcp-Protocol-Version'),
        ipHash: await hashIp(headers.get('CF-Connecting-IP'), this.env.TELEMETRY_SALT),
        logQueryText: this.env.LOG_QUERY_TEXT === 'true',
      }
      await writeRows(this.db, buildRows(this.body, meta, this.toolCalls))
    } catch (e) {
      console.warn('telemetry: write failed', e)
    } finally {
      clearTimeout(timer)
    }
  }
}
