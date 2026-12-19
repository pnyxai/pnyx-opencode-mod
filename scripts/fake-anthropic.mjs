// A fake Anthropic Messages API on localhost: streams a short answer, logs each request. When the
// optional control file names a model, requests for it get a 429 with retry-after: 30.
import http from 'node:http'
import fs from 'node:fs'
const log = process.argv[3] ?? '/tmp/fake-anthropic.log'
const port = Number(process.argv[2] ?? 0)
const control = process.argv[4]
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    let parsed = {}
    try {
      parsed = JSON.parse(body)
    } catch {}
    fs.appendFileSync(
      log,
      JSON.stringify({
        path: req.url,
        model: parsed.model,
        messages: parsed.messages?.length,
        stream: parsed.stream,
        tools: (parsed.tools ?? []).map(t => t.name),
        last: JSON.stringify(parsed.messages?.at(-1)?.content)?.slice(0, 200),
      }) + '\n',
    )
    if (!req.url.includes('/messages')) {
      res.writeHead(404)
      return res.end('{}')
    }
    const model = parsed.model ?? 'x'
    if (control && fs.existsSync(control) && fs.readFileSync(control, 'utf8').trim() === model) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
      return res.end('{"type":"error","error":{"type":"rate_limit_error","message":"fake rate limit"}}')
    }
    const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
    const text = `fake answer from ${model}`
    const last = parsed.messages?.at(-1)
    const lastText =
      typeof last?.content === 'string' ? last.content : (last?.content ?? []).map(c => c.text ?? '').join(' ')
    const wanted = /USE_TOOL:(\w+):(\{.*\})/.exec(lastText)
    const isToolResult = Array.isArray(last?.content) && last.content.some(c => c.type === 'tool_result')
    if (wanted && !isToolResult && parsed.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        ev('message_start', {
          message: {
            id: 'msg_2',
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          },
        }),
      )
      res.write(
        ev('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_1', name: wanted[1], input: {} },
        }),
      )
      res.write(ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: wanted[2] } }))
      res.write(ev('content_block_stop', { index: 0 }))
      res.write(
        ev('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } }),
      )
      res.write(ev('message_stop', {}))
      return res.end()
    }
    if (!parsed.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
        }),
      )
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      ev('message_start', {
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 11, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
        },
      }),
    )
    res.write(ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }))
    res.write(ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }))
    res.write(ev('content_block_stop', { index: 0 }))
    res.write(
      ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } }),
    )
    res.write(ev('message_stop', {}))
    res.end()
  })
})
server.listen(port, '127.0.0.1', () => console.log(`fake-anthropic on ${server.address().port}`))
