// ============================================================
// FamilyRing SMS connector for Claude
// A small MCP endpoint so a Claude app (like the shul app) can send texts
// through this server's Telnyx number. Telnyx bills per message, and the
// Telnyx key never leaves this server.
//
// Connector URL to add in claude.ai (Settings > Connectors > Add custom connector):
//   https://YOUR-SERVER/mcp/<SMS_CONNECTOR_TOKEN>
// ============================================================
module.exports = function mountSmsConnector(app, { apiKey, from, normalizePhone }) {
  const TOKEN = process.env.SMS_CONNECTOR_TOKEN || process.env.APP_TOKEN || '';
  if (!TOKEN) { console.warn('⚠️  SMS connector is OFF: set SMS_CONNECTOR_TOKEN (or APP_TOKEN).'); return; }
 
  const TOOLS = [{
    name: 'send_sms',
    description: 'Send one SMS text message from the FamilyRing Telnyx number. Really sends; the cost is billed per message by Telnyx.',
    inputSchema: {
      type: 'object',
      properties: {
        to:   { type: 'string', description: 'Recipient phone number, e.g. +17185551234 or 7185551234' },
        text: { type: 'string', description: 'Message text, at most 1600 characters' },
        from: { type: 'string', description: 'Optional sending number; defaults to TELNYX_FROM_NUMBER' }
      },
      required: ['to', 'text']
    }
  }];
 
  const ok  = (id, result) => ({ jsonrpc: '2.0', id, result });
  const err = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  const textResult = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], structuredContent: obj, isError });
 
  async function sendSms({ to, text, from: f }) {
    to = normalizePhone(String(to || ''));
    text = String(text || '');
    if (!/^\+\d{10,15}$/.test(to)) return textResult({ error: 'Invalid phone number: ' + to }, true);
    if (!text.trim()) return textResult({ error: 'Empty message' }, true);
    if (text.length > 1600) return textResult({ error: 'Message is longer than 1600 characters' }, true);
    if (!apiKey) return textResult({ error: 'TELNYX_API_KEY is not set on the server' }, true);
    const sender = f ? normalizePhone(String(f)) : from;
    const r = await fetch('https://api.telnyx.com/v2/messages', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: sender, to, text })
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (body.errors && body.errors[0] && (body.errors[0].detail || body.errors[0].title)) || ('Telnyx error ' + r.status);
      console.error(`  ❌ [MCP SMS] ${to}: ${msg}`);
      return textResult({ error: msg }, true);
    }
    console.log(`  ✅ [MCP SMS] sent to ${to}`);
    return textResult({ id: body.data && body.data.id, to, status: (body.data && body.data.to && body.data.to[0] && body.data.to[0].status) || 'queued' });
  }
 
  async function handle(msg) {
    const { id, method, params } = msg || {};
    if (id === undefined || id === null) return null; // notification: no answer
    try {
      if (method === 'initialize') return ok(id, {
        protocolVersion: (params && params.protocolVersion) || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'familyring-sms', version: '1.0.0' }
      });
      if (method === 'ping') return ok(id, {});
      if (method === 'tools/list') return ok(id, { tools: TOOLS });
      if (method === 'tools/call') {
        if (!params || params.name !== 'send_sms') return err(id, -32602, 'Unknown tool');
        return ok(id, await sendSms(params.arguments || {}));
      }
      return err(id, -32601, 'Method not found');
    } catch (e) { return ok(id, textResult({ error: e.message }, true)); }
  }
 
  app.post('/mcp/:token', async (req, res) => {
    if (req.params.token !== TOKEN) return res.status(404).json({ error: 'not found (check the secret code in the URL)' });
    const body = req.body;
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map(handle))).filter(Boolean);
      return out.length ? res.json(out) : res.status(202).end();
    }
    const out = await handle(body);
    return out ? res.json(out) : res.status(202).end();
  });
  // Open this address in a browser to check it: it says whether the code matches.
  app.get('/mcp/:token', (req, res) => {
    if (req.params.token !== TOKEN) return res.status(404).type('text').send('FamilyRing SMS: the secret code in this address does not match SMS_CONNECTOR_TOKEN.');
    res.status(405).set('Allow', 'POST').type('text').send('FamilyRing SMS connector is working. Add this same address in Claude as a custom connector.' + (apiKey ? '' : ' WARNING: TELNYX_API_KEY is not set.'));
  });
  app.delete('/mcp/:token', (req, res) => res.status(405).set('Allow', 'POST').end());
  console.log('💬 SMS connector ready at /mcp/<token>');
};
 