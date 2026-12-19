// A fake Gemini Interactions API on localhost, the one OpenCode 2.6.4 calls for Gemini models:
// streams a short answer, logs each request.
import http from 'node:http'
import fs from 'node:fs'
const log = process.argv[3] ?? '/tmp/fake-gemini.log'
const port = Number(process.argv[2] ?? 0)
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    let parsed = {}
    try {
      parsed = JSON.parse(body)
    } catch {}
    const isInteraction = (req.url ?? '').endsWith('/interactions')
    fs.appendFileSync(
      log,
      JSON.stringify({
        path: req.url,
        model: parsed.model,
        tools: (parsed.tools ?? []).map(t => t.name),
      }) + '\n',
    )
    if (isInteraction) {
      const text = `fake answer from ${parsed.model}`
      const usage = { total_input_tokens: 11, total_cached_tokens: 3, total_output_tokens: 7, total_tokens: 18 }
      const event = data => `data: ${JSON.stringify(data)}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(event({ event_type: 'interaction.created', interaction: { id: 'int_1' } }))
      res.write(event({ event_type: 'step.start', index: 0, step: { type: 'model_output', content: [] } }))
      res.write(event({ event_type: 'step.delta', index: 0, delta: { type: 'text', text } }))
      res.write(event({ event_type: 'step.stop', index: 0 }))
      res.write(
        event({ event_type: 'interaction.completed', interaction: { id: 'int_1', status: 'completed', usage } }),
      )
      return res.end()
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":{"code":404,"message":"not found","status":"NOT_FOUND"}}')
  })
})
server.listen(port, '127.0.0.1', () => console.log(`fake-gemini on ${server.address().port}`))
