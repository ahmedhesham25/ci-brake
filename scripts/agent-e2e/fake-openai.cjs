// Fake OpenAI Responses API. First turn: an exec_command call running $FAKE_CMD.
// After a function_call_output: logs it (TOOL_RESULT line) and ends the turn. No real API.
const http = require('node:http');
const fs = require('node:fs');
const { PORT, FAKE_CMD, FAKE_LOG } = process.env;
const log = (s) => fs.appendFileSync(FAKE_LOG, s + '\n');
let n = 0;
http
  .createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      log(`${req.method} ${req.url}`);
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [], models: [] }));
      }
      let j = {};
      try { j = JSON.parse(body); } catch {}
      const out = (j.input || []).filter((i) => i.type === 'function_call_output');
      if (out.length) log('TOOL_RESULT ' + JSON.stringify(out.at(-1)));
      const item = out.length
        ? { type: 'message', role: 'assistant', id: 'msg_2', content: [{ type: 'output_text', text: 'done', annotations: [] }] }
        : { type: 'function_call', id: 'fc_1', name: 'exec_command', arguments: JSON.stringify({ cmd: FAKE_CMD }), call_id: 'call_fake1' };
      n++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (d) => res.write(`event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
      ev({ type: 'response.created', response: { id: 'resp_' + n } });
      ev({ type: 'response.output_item.done', output_index: 0, item });
      ev({ type: 'response.completed', response: { id: 'resp_' + n, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } });
      res.end();
    });
  })
  .listen(Number(PORT), '127.0.0.1');
