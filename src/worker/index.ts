import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createServer } from '../mcp/server.js'
import { loadConfig } from '../core/config.js'
import { UsageRecorder } from './telemetry.js'
import type { UsageDb } from './telemetry.js'

interface Env {
  HISTORYLAB_VECTOR_API_KEY: string
  CLIENT_API_KEY?: string
  VECTOR_SEARCH: { fetch: typeof fetch }
  USAGE_DB?: UsageDb
  TELEMETRY_SALT?: string
  LOG_QUERY_TEXT?: string
  /** Set to "off" to hide the tools that need the Corpus API (api.foiarchive.org). */
  CORPUS_TOOLS?: string
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

// CORS headers for browser-based MCP clients
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Protocol-Version',
}

function jsonRpcError(status: number, code: number, message: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', ...extraHeaders },
  })
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    // Health check
    if (url.pathname === '/health') {
      return new Response('ok', { status: 200 })
    }

    // Only handle /mcp path
    if (url.pathname !== '/mcp') {
      return new Response(JSON.stringify({
        name: 'history-lab-mcp',
        version: '0.1.0',
        description: 'MCP server for searching ~5M declassified historical documents',
        mcp_endpoint: '/mcp',
        health_endpoint: '/health',
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS })
    }

    // Stateless server: no server-to-client SSE stream (GET) and no sessions to end (DELETE).
    // The MCP streamable HTTP spec says to answer such a GET with 405.
    if (request.method !== 'POST') {
      return jsonRpcError(405, -32000, 'Method not allowed.', { Allow: 'POST, OPTIONS' })
    }

    // Optional client auth
    if (env.CLIENT_API_KEY) {
      const auth = request.headers.get('Authorization')
      if (auth !== `Bearer ${env.CLIENT_API_KEY}`) {
        return new Response('Unauthorized', { status: 401 })
      }
    }

    try {
      const recorder = await UsageRecorder.start(request, env)

      // Create config with service binding for worker-to-worker calls
      const config = loadConfig({
        vectorApiKey: env.HISTORYLAB_VECTOR_API_KEY,
        vectorFetch: env.VECTOR_SEARCH.fetch.bind(env.VECTOR_SEARCH),
      })

      const server = createServer(config, recorder?.hooks, { corpusTools: env.CORPUS_TOOLS !== 'off' })
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined, // stateless
      })

      await server.connect(transport)

      const response = await transport.handleRequest(request)

      const headers = new Headers(response.headers)
      for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value)

      const body = recorder ? recorder.finish(response, ctx) : response.body
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    } catch (e) {
      console.error('mcp request failed', e)
      return jsonRpcError(500, -32603, 'Internal server error')
    }
  },
}
