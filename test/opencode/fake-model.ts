// A scripted stand-in for an OpenAI-compatible chat model, so OpenCode can run with no API key.
// Every request is recorded; `script` decides each reply (plain text, or one tool call).
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface ChatMessage {
  role: string
  content?: unknown
  tool_calls?: unknown
}
export interface ChatRequest {
  messages: ChatMessage[]
  tools?: { function?: { name?: string } }[]
  stream?: boolean
}
export type Reply = { text: string } | { toolCall: { name: string; arguments: Record<string, unknown> } }

/** A message's text, whatever shape the client sent it in. */
export const textOf = (m: ChatMessage | undefined): string =>
  m === undefined ? '' : typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')

export class FakeModel {
  readonly requests: ChatRequest[] = []
  #server: Server | undefined
  readonly #script: (req: ChatRequest) => Reply
  constructor(script: (req: ChatRequest) => Reply) {
    this.#script = script
  }

  async start(): Promise<number> {
    const server = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const url = req.url ?? ''
      if (req.method === 'GET' && url.endsWith('/models')) {
        res.setHeader('content-type', 'application/json')
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }))
      }
      if (!url.endsWith('/chat/completions')) {
        res.writeHead(404)
        return res.end()
      }
      const body = JSON.parse(raw) as ChatRequest
      this.requests.push(body)
      const reply = this.#script(body)
      const created = Math.floor(Date.now() / 1000)
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      const toolCalls =
        'toolCall' in reply
          ? [{ id: `call_${this.requests.length}`, type: 'function', function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.arguments) } }]
          : undefined
      const finish = toolCalls ? 'tool_calls' : 'stop'
      if (body.stream === false) {
        res.setHeader('content-type', 'application/json')
        const message = toolCalls ? { role: 'assistant', content: null, tool_calls: toolCalls } : { role: 'assistant', content: (reply as { text: string }).text }
        return res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created, model: 'fake-model', choices: [{ index: 0, message, finish_reason: finish }], usage }))
      }
      const base = { id: 'c', object: 'chat.completion.chunk', created, model: 'fake-model' }
      const delta = toolCalls
        ? { role: 'assistant', tool_calls: toolCalls.map((t, index) => ({ index, ...t })) }
        : { role: 'assistant', content: (reply as { text: string }).text }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`)
      res.end('data: [DONE]\n\n')
    })
    this.#server = server
    await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
    return (server.address() as AddressInfo).port
  }

  async close() {
    await new Promise<void>(ok => (this.#server ? this.#server.close(() => ok()) : ok()))
  }
}
