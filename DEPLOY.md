# IN MCP v2.0.0 — Deploy to Railway

## What changed
- **THE FIX**: `loadInvoices()` no longer uses `lifecycle=active`
- Fetches ALL invoices with no filter
- Splits client-side on `archived_at` (handles 0, "0", null, undefined, "")
- Restores 6 hidden invoices worth $1,383.17 to all tools

## Files
- `server.js` — full MCP server
- `package.json` — dependencies

## Deploy Steps

### Option A — Git push to existing Railway service
```powershell
cd W:\SERVERS\IN-MCP-V2
git init
git add .
git commit -m "v2.0.0 — fix archived_at bug, restore 6 hidden invoices"
# Link to your existing Railway project:
railway link
railway up
```

### Option B — New Railway service
```powershell
cd W:\SERVERS\IN-MCP-V2
npm install
railway login
railway init
railway up
```

## Environment Variables on Railway
No changes needed — IN_API_TOKEN is already set on the service.
If you need to set it manually:
```
IN_API_TOKEN = zxoYVcxvJjaRKm4jBilAeRmt0RQWw3HCdT9EHuEdpShG9nqyCHtmGecM7meheQE2
```

## Verify after deploy
Hit: https://woodberrymill-mcp-production.up.railway.app/health
Should return: `{"status":"ok","version":"2.0.0","fix":"archived_at-bug-fixed..."}`

Then in Claude: in_who_owes_me should show $5,627.12 across 13 invoices instead of $4,243.95 / 7.
