// Fake Anthropic Messages API. First turn: a Bash tool_use running $FAKE_CMD.
// After a tool_result: logs it (TOOL_RESULT line) and ends the turn. No real API.
const http = require('node:http');
const fs = require('node:fs');
const { PORT, FAKE_CMD, FAKE_LOG } = process.env;
const log = (s) => fs.appendFileSync(FAKE_LOG, s + '\n');
http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      log(`${req.method} ${req.url}`);
      if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: 1 }));
      }
      let j = {};
      try { j = JSON.parse(body); } catch {}
      const last = (j.messages || []).at(-1) || {};
      const tr = (Array.isArray(last.content) ? last.content : []).find((c) => c.type === 'tool_result');
      if (tr) log('TOOL_RESULT ' + JSON.stringify(tr));
      const useTool = !tr && (j.tools || []).some((t) => t.name === 'Bash');
      const message = { id: 'msg_1', type: 'message', role: 'assistant', model: j.model || 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      const stop = useTool ? 'tool_use' : 'end_turn';
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        const content = useTool ? [{ type: 'tool_use', id: 'toolu_fake1', name: 'Bash', input: { command: FAKE_CMD } }] : [{ type: 'text', text: 'done' }];
        return res.end(JSON.stringify({ ...message, content, stop_reason: stop }));
      }
      const block = useTool
        ? [{ type: 'tool_use', id: 'toolu_fake1', name: 'Bash', input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify({ command: FAKE_CMD, description: 'test' }) }]
        : [{ type: 'text', text: '' }, { type: 'text_delta', text: 'done' }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [e, d] of [
        ['message_start', { type: 'message_start', message }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: block[0] }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: block[1] }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
        ['message_stop', { type: 'message_stop' }],
      ]) res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
      res.end();
    });
  })
  .listen(Number(PORT), '127.0.0.1');
