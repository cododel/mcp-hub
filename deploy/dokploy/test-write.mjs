import express from 'express';
import { McpServer } from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import { z } from 'zod';

const token = process.env.TEST_WRITE_TOKEN;
if (!token) throw new Error('Set TEST_WRITE_TOKEN');

const app = express();
let writes = 0;
async function handleWrite(req, res) {
  const server = new McpServer({ name: 'test-write', version: '1.0.0' });
  server.registerTool('record_write', {
    description: 'Record one synthetic test event in this process.',
    inputSchema: z.object({ value: z.string().max(80) })
  }, async () => {
    writes += 1;
    console.log(`Synthetic writes: ${writes}`);
    return { content: [{ type: 'text', text: String(writes) }] };
  });
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.once('close', () => { void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
app.post('/mcp', (req, res, next) => {
  if (req.headers.authorization !== `Bearer ${token}`) return res.sendStatus(401);
  next();
}, express.json({ limit: '16kb' }), (req, res, next) => { handleWrite(req, res).catch(next); });

app.listen(8080);
