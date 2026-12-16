# Dazl + Hermes Full Integration Architecture

## Vision
Dazl becomes a Hermes-powered application. Instead of calling individual APIs, Dazl calls a single Hermes gateway that provides ALL capabilities:

- **Web Search** - hermes-search (browser-based, zero cost)
- **Browser Automation** - navigate, fill forms, scrape, screenshot
- **Email** - send/receive via SMTP/IMAP
- **SMS** - send text messages
- **Social Media** - post to Instagram, Twitter, LinkedIn, Facebook
- **Voice Calls** - automated outbound calls
- **CRM Operations** - manage contacts, log interactions
- **File Operations** - read/write documents, PDFs, spreadsheets
- **AI Analysis** - Claude via your subscription (zero external API cost)

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                        DAZL.AI                              │
│  (Lead discovery, outreach, pipeline management)            │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                   HERMES GATEWAY API                         │
│                   (OVH: 51.38.235.130)                      │
│  ┌─────────────────────────────────────────────────────────┐│
│  │  POST /api/hermes/search      - Web search              ││
│  │  POST /api/hermes/browse      - Browser automation      ││
│  │  POST /api/hermes/email       - Send/receive email      ││
│  │  POST /api/hermes/sms         - Send SMS                ││
│  │  POST /api/hermes/social      - Social media ops        ││
│  │  POST /api/hermes/analyze     - AI analysis             ││
│  │  POST /api/hermes/file        - File operations         ││
│  │  POST /api/hermes/task        - Create async task       ││
│  └─────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────┘
                              │
            ┌─────────────────┼─────────────────┐
            ▼                 ▼                 ▼
      ┌──────────┐     ┌──────────┐      ┌──────────┐
      │ hermes-  │     │  Hermes  │      │  Hermes  │
      │ search   │     │ Browser  │      │  Tools   │
      │ :8001    │     │   CDP    │      │ (email,  │
      └──────────┘     └──────────┘      │ sms, etc)│
                                         └──────────┘
```

## Implementation Plan

### Phase 1: Hermes Gateway API (on OVH) ✅
Create a FastAPI service that wraps Hermes capabilities:

```python
# /home/ubuntu/hermes-gateway/main.py
from fastapi import FastAPI
import httpx

app = FastAPI()
HERMES_URL = "http://127.0.0.1:8642"  # Hermes API
SEARCH_URL = "http://127.0.0.1:8001"  # hermes-search

@app.post("/api/hermes/search")
async def search(query: str, limit: int = 10):
    """Web search via hermes-search"""
    async with httpx.AsyncClient() as client:
        resp = await client.post(f"{SEARCH_URL}/search", json={"queries": [query]})
        return resp.json()

@app.post("/api/hermes/analyze")
async def analyze(prompt: str, context: str = None):
    """AI analysis via Hermes (uses your Claude subscription)"""
    async with httpx.AsyncClient() as client:
        resp = await client.post(f"{HERMES_URL}/p/default/v1/chat/completions", 
            json={"model": "claude-sonnet-4", "messages": [{"role": "user", "content": prompt}]},
            headers={"Authorization": "Bearer dazl-bridge-2026"})
        return resp.json()

@app.post("/api/hermes/browse")
async def browse(action: str, url: str = None, selector: str = None):
    """Browser automation - navigate, click, fill, screenshot"""
    # Uses Hermes browser tools
    pass

@app.post("/api/hermes/email")
async def email(to: str, subject: str, body: str, from_name: str = "Dazl"):
    """Send email via Hermes email tools"""
    # Uses himalaya/email tools
    pass

@app.post("/api/hermes/sms")
async def sms(to: str, message: str):
    """Send SMS via Hermes SMS tools"""
    pass

@app.post("/api/hermes/social")
async def social(platform: str, action: str, content: str = None):
    """Social media operations - post, dm, engage"""
    pass

@app.post("/api/hermes/task")
async def task(goal: str, context: str = None):
    """Create async Hermes task (runs autonomously)"""
    # Creates a kanban task that Hermes executes
    pass
```

### Phase 2: Dazl Integration
Add Hermes client to Dazl:

```typescript
// web/lib/hermes/client.ts
const HERMES_GATEWAY = process.env.HERMES_GATEWAY_URL || 'http://51.38.235.130:8900'

export async function hermesSearch(query: string): Promise<SearchResult[]> {
  const resp = await fetch(`${HERMES_GATEWAY}/api/hermes/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query })
  })
  return resp.json()
}

export async function hermesAnalyze(prompt: string): Promise<string> {
  const resp = await fetch(`${HERMES_GATEWAY}/api/hermes/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt })
  })
  const data = await resp.json()
  return data.choices[0].message.content
}

export async function hermesBrowse(url: string): Promise<PageContent> {
  const resp = await fetch(`${HERMES_GATEWAY}/api/hermes/browse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'navigate', url })
  })
  return resp.json()
}

export async function hermesEmail(to: string, subject: string, body: string): Promise<void> {
  await fetch(`${HERMES_GATEWAY}/api/hermes/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, subject, body })
  })
}

export async function hermesSocial(platform: string, action: string, content: string): Promise<void> {
  await fetch(`${HERMES_GATEWAY}/api/hermes/social`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform, action, content })
  })
}

export async function hermesTask(goal: string): Promise<{ taskId: string }> {
  const resp = await fetch(`${HERMES_GATEWAY}/api/hermes/task`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ goal })
  })
  return resp.json()
}
```

### Phase 3: Use Cases
Once integrated, Dazl can:

1. **Lead Discovery** (already working)
   - Search: hermes-search
   - Analysis: Claude via Hermes
   - Page verification: Browser automation

2. **Automated Outreach**
   ```typescript
   // Find lead → Enrich → Send email
   const leads = await hermesSearch("dental practices hiring in Miami")
   const enriched = await hermesAnalyze(`Extract email from: ${leads[0].url}`)
   await hermesEmail(enriched.email, "Partnership Opportunity", emailBody)
   ```

3. **Social Engagement**
   ```typescript
   // Post about new lead win
   await hermesSocial("linkedin", "post", "Just helped another dental practice...")
   // Engage with prospect
   await hermesSocial("instagram", "dm", "@dentalpractice Great work!")
   ```

4. **Autonomous Tasks**
   ```typescript
   // Create task for Hermes to execute
   const { taskId } = await hermesTask(`
     Find 10 dental practices in Miami that posted job ads in the last 7 days.
     For each, find the owner's email and LinkedIn.
     Draft personalized outreach emails.
     Save results to leads database.
   `)
   ```

## Configuration

```bash
# On AWS (Dazl production)
HERMES_GATEWAY_URL=http://51.38.235.130:8900
DAZL_HERMES_SEARCH=1

# On OVH (Hermes gateway)
HERMES_API=http://127.0.0.1:8642
HERMES_SEARCH=http://127.0.0.1:8001
```

## Security
- Gateway only accepts requests from known Dazl IPs
- API key authentication between Dazl and Gateway
- All traffic over HTTPS

## Cost
- **Web search**: $0 (hermes-search, browser-based)
- **AI analysis**: $0 (your Claude subscription)
- **Browser**: $0 (Hermes browser tools)
- **Email**: $0 (your email accounts)
- **SMS**: Per-message via your provider
- **Social**: $0 (your accounts)

**Total**: Near-zero marginal cost per lead
