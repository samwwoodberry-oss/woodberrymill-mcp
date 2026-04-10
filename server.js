/**
 * Woodberrymill Invoice Ninja MCP Server v2.0.0
 *
 * FIXES vs v1:
 *   1. Never use lifecycle=active — load ALL invoices, split on archived_at client-side
 *   2. 4-point conflict check on every payment (stale-balance, already-paid, no-client_id, over-balance)
 *   3. _Deleted migration artifact filter
 *   4. archived_at inconsistency handled (0 / "0" / null / undefined / "" = not archived)
 */

import { McpServer }       from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z }               from "zod";
import express             from "express";

const API_TOKEN = process.env.IN_API_TOKEN || "zxoYVcxvJjaRKm4jBilAeRmt0RQWw3HCdT9EHuEdpShG9nqyCHtmGecM7meheQE2";
const BASE_URL  = "https://invoicing.co/api/v1";

const HEADERS = {
  'accept':           'application/json',
  'content-type':     'application/json',
  'x-api-token':      API_TOKEN,
  'x-react':          'true',
  'x-requested-with': 'XMLHttpRequest'
};

// ─── CORE DATA FETCH ─────────────────────────────────────────────────────────

/**
 * Load ALL invoices with NO lifecycle filter.
 * Split active vs archived client-side using archived_at.
 * archived_at is inconsistent across records: 0 / "0" / null / undefined / "" = active.
 * NEVER pass lifecycle=active — it silently returns archived records too.
 */
async function loadInvoices() {
  let all = [], page = 1;
  while (true) {
    const r = await fetch(
      `${BASE_URL}/invoices?include=client&per_page=500&page=${page}&sort=id|desc`,
      { headers: HEADERS }
    );
    if (!r.ok) throw new Error(`IN API error ${r.status}`);
    const data  = await r.json();
    const batch = data.data || [];
    all = all.concat(batch);
    if (page >= (data.meta?.pagination?.total_pages || 1) || !batch.length) break;
    page++;
  }

  // Remove _Deleted migration artifacts from old system import
  all = all.filter(i => !(i.number || '').match(/_[Dd]eleted/));

  // Conflict-safe archived_at check — handles every possible falsy variant
  const isArchived = i =>
    i.archived_at !== null      &&
    i.archived_at !== undefined &&
    i.archived_at !== '0'       &&
    i.archived_at !== 0         &&
    i.archived_at !== '';

  return {
    active:   all.filter(i => !isArchived(i)),
    archived: all.filter(i =>  isArchived(i))
  };
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

const fmtDate = d => {
  if (!d) return '—';
  try { return new Date(d).toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' }); }
  catch { return String(d); }
};

const fmtMoney = n =>
  '$' + parseFloat(n || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const isOverdue = inv =>
  !!inv.due_date &&
  new Date(inv.due_date) < new Date() &&
  ![4,5].includes(parseInt(inv.status_id)) &&
  parseFloat(inv.balance) > 0;

const statusLabel = inv => {
  const map = { 1:'Draft', 2:'Sent', 3:'Partial', 4:'Paid', 5:'Cancelled', 6:'Overdue' };
  let label = map[parseInt(inv.status_id)] || `Status ${inv.status_id}`;
  if (inv.viewed_at && parseInt(inv.status_id) === 2) label = 'Sent (Viewed)';
  if (isOverdue(inv)) label += ' ⚠️ OVERDUE';
  return label;
};

const clientName = inv => inv.client?.name || inv.client_id || '?';

async function findByNumber(num) {
  const { active, archived } = await loadInvoices();
  const n = (num || '').toUpperCase().trim();
  return [...active, ...archived].find(
    i => (i.number || '').toUpperCase() === n ||
         (i.number || '').toUpperCase() === 'INV' + n
  );
}

// ─── MCP SERVER ───────────────────────────────────────────────────────────────

const server = new McpServer({ name: "woodberrymill-invoice-ninja", version: "2.0.0" });

// ── in_dashboard_summary ──────────────────────────────────────────────────────
server.tool("in_dashboard_summary", "Overview: active jobs, owed, collected, overdue.", {}, async () => {
  const { active } = await loadInvoices();
  const open      = active.filter(i => parseFloat(i.balance) > 0 && ![4,5].includes(parseInt(i.status_id)));
  const overdue   = open.filter(isOverdue);
  const totalOwed = open.reduce((s,i)  => s + parseFloat(i.balance      || 0), 0);
  const collected = active.reduce((s,i) => s + parseFloat(i.paid_to_date|| 0), 0);

  let out = `## Woodberrymill Dashboard\n`;
  out += `Active: ${active.length} | Owed: ${fmtMoney(totalOwed)} | Collected: ${fmtMoney(collected)} | Overdue: ${overdue.length}\n\n`;
  out += `### Open Invoices\n`;
  for (const inv of open.sort((a,b) => parseFloat(b.balance) - parseFloat(a.balance))) {
    out += `**${inv.number}** | ${clientName(inv)}\n`;
    out += `  Status: ${statusLabel(inv)}\n`;
    out += `  Amount: ${fmtMoney(inv.amount)} | Paid: ${fmtMoney(inv.paid_to_date)} | Balance: ${fmtMoney(inv.balance)}\n`;
    out += `  Date: ${fmtDate(inv.date)} | Due: ${fmtDate(inv.due_date)}\n`;
    if (inv.public_notes) out += `  Notes: ${inv.public_notes.substring(0, 150)}\n`;
    out += '\n';
  }
  return { content: [{ type:"text", text: out }] };
});

// ── in_who_owes_me ────────────────────────────────────────────────────────────
server.tool("in_who_owes_me", "Clients with outstanding balances sorted by amount.", {
  overdue_only: z.boolean().default(false).describe("Only show overdue invoices")
}, async ({ overdue_only }) => {
  const { active } = await loadInvoices();
  let open = active.filter(i => parseFloat(i.balance) > 0 && ![4,5].includes(parseInt(i.status_id)));
  if (overdue_only) open = open.filter(isOverdue);
  open.sort((a,b) => parseFloat(b.balance) - parseFloat(a.balance));

  const total = open.reduce((s,i) => s + parseFloat(i.balance || 0), 0);
  let out = `## Outstanding: ${fmtMoney(total)}\n\n`;
  for (const inv of open) {
    const od     = isOverdue(inv);
    const odDays = od ? Math.floor((new Date() - new Date(inv.due_date)) / 86400000) : 0;
    out += `**${clientName(inv)}** — ${inv.number} — ${fmtMoney(inv.balance)}`;
    if (inv.due_date) out += ` (due ${fmtDate(inv.due_date)})`;
    if (od) out += ` ⚠️ ${odDays}d overdue`;
    out += '\n';
  }
  return { content: [{ type:"text", text: out }] };
});

// ── in_record_payment ─────────────────────────────────────────────────────────
server.tool("in_record_payment", "Record a payment for an invoice.", {
  invoice_number: z.string(),
  amount:         z.number().positive(),
  date:           z.string().optional().describe("YYYY-MM-DD — defaults to today"),
  method:         z.enum(["cash","check","bank_transfer","paypal","venmo","credit_card","ach"]).default("bank_transfer"),
  note:           z.string().optional()
}, async ({ invoice_number, amount, date, method, note }) => {

  // ── CONFLICT CHECK 1: always fetch live — never trust stale data ────────────
  const inv = await findByNumber(invoice_number);
  if (!inv)
    return { content: [{ type:"text", text:`❌ Invoice ${invoice_number} not found.` }] };

  // ── CONFLICT CHECK 2: reject if already fully paid ──────────────────────────
  if (parseInt(inv.status_id) === 4 || parseFloat(inv.balance) <= 0)
    return { content: [{ type:"text", text:`❌ Invoice ${invoice_number} is already paid (balance: ${fmtMoney(inv.balance)}). Nothing recorded.` }] };

  // ── CONFLICT CHECK 3: client_id must resolve — two locations in API response ─
  const clientId = inv.client_id || inv.client?.id;
  if (!clientId)
    return { content: [{ type:"text", text:`❌ Cannot resolve client_id for ${invoice_number}. Check IN directly before retrying.` }] };

  // ── CONFLICT CHECK 4: amount cannot exceed current live balance ──────────────
  const balance = parseFloat(inv.balance);
  if (amount > balance + 0.01)
    return { content: [{ type:"text", text:`❌ ${fmtMoney(amount)} exceeds live balance ${fmtMoney(balance)} on ${invoice_number}.` }] };

  const typeMap = { cash:1, bank_transfer:2, paypal:3, check:4, credit_card:5, venmo:6, ach:9 };
  const payload = {
    client_id:     clientId,
    amount:        amount,                              // float — NEVER string
    date:          date || new Date().toISOString().split('T')[0],
    type_id:       parseInt(typeMap[method] || 2),     // integer — NEVER string
    invoices:      [{ invoice_id: inv.id, amount }],
    private_notes: note || ''
  };

  const r    = await fetch(`${BASE_URL}/payments`, { method:'POST', headers: HEADERS, body: JSON.stringify(payload) });
  const data = await r.json();
  if (data.errors || !data.data) {
    console.error('[in_record_payment] FAILED:', JSON.stringify(data));
    return { content: [{ type:"text", text:`❌ Payment failed: ${JSON.stringify(data.errors || data)}` }] };
  }
  return { content: [{ type:"text", text:`✅ Payment of ${fmtMoney(amount)} recorded on ${invoice_number}. New balance: ${fmtMoney(balance - amount)}` }] };
});

// ── in_update_invoice ─────────────────────────────────────────────────────────
server.tool("in_update_invoice", "Update due date or notes on an invoice.", {
  invoice_number: z.string(),
  due_date:       z.string().optional().describe("YYYY-MM-DD"),
  public_notes:   z.string().optional(),
  private_notes:  z.string().optional()
}, async ({ invoice_number, due_date, public_notes, private_notes }) => {
  const inv = await findByNumber(invoice_number);
  if (!inv) return { content: [{ type:"text", text:`❌ Invoice ${invoice_number} not found.` }] };

  const updates = {};
  if (due_date      !== undefined) updates.due_date      = due_date;
  if (public_notes  !== undefined) updates.public_notes  = public_notes;
  if (private_notes !== undefined) updates.private_notes = private_notes;

  const r    = await fetch(`${BASE_URL}/invoices/${inv.id}`, { method:'PUT', headers: HEADERS, body: JSON.stringify(updates) });
  const data = await r.json();
  if (!data.data) return { content: [{ type:"text", text:`❌ Update failed: ${JSON.stringify(data)}` }] };
  return { content: [{ type:"text", text:`✅ Invoice ${invoice_number} updated.` }] };
});

// ── in_archive_invoice ────────────────────────────────────────────────────────
server.tool("in_archive_invoice", "Archive a completed invoice.", {
  invoice_number: z.string()
}, async ({ invoice_number }) => {
  const inv = await findByNumber(invoice_number);
  if (!inv) return { content: [{ type:"text", text:`❌ Invoice ${invoice_number} not found.` }] };

  const r    = await fetch(`${BASE_URL}/invoices?action=archive`, {
    method:'POST', headers: HEADERS, body: JSON.stringify({ ids: [inv.id] })
  });
  await r.json();
  return { content: [{ type:"text", text:`✅ Invoice ${invoice_number} archived.` }] };
});

// ── in_revenue_summary ────────────────────────────────────────────────────────
server.tool("in_revenue_summary", "Revenue for a date range. Defaults to current calendar year.", {
  start_date: z.string().optional().describe("YYYY-MM-DD"),
  end_date:   z.string().optional().describe("YYYY-MM-DD")
}, async ({ start_date, end_date }) => {
  const { active } = await loadInvoices();
  const start = start_date ? new Date(start_date) : new Date(new Date().getFullYear(), 0, 1);
  const end   = end_date   ? new Date(end_date)   : new Date();

  const inRange   = active.filter(i => { const d = new Date(i.date); return d >= start && d <= end; });
  const invoiced  = inRange.reduce((s,i) => s + parseFloat(i.amount       || 0), 0);
  const collected = inRange.reduce((s,i) => s + parseFloat(i.paid_to_date || 0), 0);
  const owed      = inRange.reduce((s,i) => s + parseFloat(i.balance      || 0), 0);

  return { content: [{ type:"text", text:
    `## Revenue ${start.toLocaleDateString()} – ${end.toLocaleDateString()}\n` +
    `Invoiced: ${fmtMoney(invoiced)} | Collected: ${fmtMoney(collected)} | Outstanding: ${fmtMoney(owed)}\n` +
    `Invoice count: ${inRange.length}\n`
  }]};
});

// ── in_upcoming_due ───────────────────────────────────────────────────────────
server.tool("in_upcoming_due", "Next N invoices due, sorted by due date.", {
  n: z.number().default(10)
}, async ({ n }) => {
  const { active } = await loadInvoices();
  const upcoming = active
    .filter(i => parseFloat(i.balance) > 0 && i.due_date && new Date(i.due_date) >= new Date())
    .sort((a,b) => new Date(a.due_date) - new Date(b.due_date))
    .slice(0, n);

  let out = `## Next ${n} Due\n\n`;
  for (const inv of upcoming)
    out += `**${inv.number}** | ${clientName(inv)} | ${fmtMoney(inv.balance)} | due ${fmtDate(inv.due_date)}\n`;
  if (!upcoming.length) out += 'No upcoming invoices with due dates.\n';
  return { content: [{ type:"text", text: out }] };
});

// ─── HTTP / SSE TRANSPORT ─────────────────────────────────────────────────────

const app        = express();
const transports = new Map();
app.use(express.json());

app.get('/mcp', async (req, res) => {
  const transport = new SSEServerTransport('/messages', res);
  transports.set(transport.sessionId, transport);
  res.on('close', () => transports.delete(transport.sessionId));
  await server.connect(transport);
});

app.post('/messages', async (req, res) => {
  const transport = transports.get(req.query.sessionId);
  if (!transport) return res.status(404).json({ error:'Session not found' });
  await transport.handlePostMessage(req, res, req.body);
});

app.get('/health', (_, res) => res.json({
  status:  'ok',
  version: '2.0.0',
  conflict_checks: ['live-fetch','already-paid','client_id-resolved','balance-guard'],
  fix:     'archived_at-bug-fixed — all invoices loaded, no lifecycle filter'
}));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () =>
  console.log(`[IN-MCP v2.0.0] :${PORT} — archived_at fixed, 4-point conflict check active`)
);
