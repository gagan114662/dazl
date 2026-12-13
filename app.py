"""
Dazl - Multi-tenant lead finding service
FastAPI backend with PostgreSQL and Redis
"""
from fastapi import FastAPI, Request, HTTPException, Depends, BackgroundTasks
from fastapi.responses import HTMLResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, EmailStr
from datetime import datetime
import uuid
import json
import os
import asyncpg
import redis.asyncio as redis
from contextlib import asynccontextmanager

# Configuration
DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://localhost/dazl")
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")
API_SECRET = os.environ["API_SECRET"]  # local default omitted from public handover

# Global connections
db_pool = None
redis_client = None

@asynccontextmanager
async def lifespan(app: FastAPI):
    global db_pool, redis_client
    db_pool = await asyncpg.create_pool(DATABASE_URL, min_size=5, max_size=20)
    redis_client = redis.from_url(REDIS_URL)
    yield
    await db_pool.close()
    await redis_client.close()

app = FastAPI(title="Dazl", lifespan=lifespan)

# Models
class LeadRequest(BaseModel):
    email: EmailStr
    offer: str
    company_name: str | None = None

class LeadResult(BaseModel):
    request_id: str
    leads: list[dict]

# Landing page HTML
LANDING_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Dazl | Find buyers worth reaching</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { 
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0a0a0a; color: #fff; min-height: 100vh;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      padding: 2rem;
    }
    .container { max-width: 600px; text-align: center; }
    h1 { font-size: 2.5rem; margin-bottom: 1rem; }
    .tagline { font-size: 1.25rem; color: #888; margin-bottom: 2rem; }
    .value-prop { 
      background: #111; border: 1px solid #222; border-radius: 12px; 
      padding: 2rem; margin-bottom: 2rem; text-align: left;
    }
    .value-prop h2 { font-size: 1.1rem; color: #fff; margin-bottom: 1rem; }
    .value-prop ul { list-style: none; }
    .value-prop li { padding: 0.5rem 0; color: #ccc; }
    .value-prop li::before { content: "✓ "; color: #4ade80; }
    form { display: flex; flex-direction: column; gap: 1rem; }
    input, textarea { 
      background: #111; border: 1px solid #333; border-radius: 8px;
      padding: 1rem; color: #fff; font-size: 1rem; width: 100%;
    }
    input:focus, textarea:focus { outline: none; border-color: #4ade80; }
    textarea { min-height: 100px; resize: vertical; }
    button { 
      background: #4ade80; color: #000; border: none; border-radius: 8px;
      padding: 1rem 2rem; font-size: 1rem; font-weight: 600; cursor: pointer;
      transition: background 0.2s;
    }
    button:hover { background: #22c55e; }
    .footer { margin-top: 3rem; color: #666; font-size: 0.875rem; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Dazl</h1>
    <p class="tagline">Find buyers when they're ready to buy</p>
    
    <div class="value-prop">
      <h2>Not another lead database.</h2>
      <ul>
        <li>Tell me what you sell</li>
        <li>I find companies with dated buying signals</li>
        <li>Hired someone, raised money, announced something</li>
        <li>You get the company, contact, and source</li>
        <li>You decide what to send</li>
      </ul>
    </div>
    
    <form action="/request" method="POST">
      <input type="email" name="email" placeholder="Your email" required>
      <input type="text" name="company_name" placeholder="Your company name (optional)">
      <textarea name="offer" placeholder="What do you sell? Who's your ideal customer?" required></textarea>
      <button type="submit">Find my buyers</button>
    </form>
    
    <p class="footer">Powered by Ziggy. No spam, no databases, just research.</p>
  </div>
</body>
</html>"""

SUCCESS_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Request Received | Dazl</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { 
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #0a0a0a; color: #fff; min-height: 100vh;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      padding: 2rem;
    }
    .container { max-width: 500px; text-align: center; }
    .success { background: #052e16; border: 1px solid #4ade80; padding: 2rem; border-radius: 12px; }
    h1 { color: #4ade80; margin-bottom: 1rem; font-size: 1.5rem; }
    p { color: #ccc; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="container">
    <div class="success">
      <h1>Got it!</h1>
      <p>I'm researching buyers for you now. You'll get an email with leads within 24 hours.</p>
      <p style="margin-top: 1rem; font-size: 0.875rem;">Request ID: {request_id}</p>
    </div>
  </div>
</body>
</html>"""

# Routes
@app.get("/", response_class=HTMLResponse)
async def landing_page():
    return LANDING_HTML

@app.post("/request")
async def submit_request(request: Request, background_tasks: BackgroundTasks):
    form = await request.form()
    email = form.get("email")
    offer = form.get("offer")
    company_name = form.get("company_name", "")
    
    if not email or not offer:
        raise HTTPException(status_code=400, detail="Missing email or offer")
    
    request_id = str(uuid.uuid4())
    created_at = datetime.utcnow()
    
    # Store in database
    async with db_pool.acquire() as conn:
        await conn.execute("""
            INSERT INTO requests (id, email, company_name, offer, status, created_at)
            VALUES ($1, $2, $3, $4, 'pending', $5)
        """, request_id, email, company_name, offer, created_at)
    
    # Queue job for processing
    job = {
        "request_id": request_id,
        "email": email,
        "offer": offer,
        "company_name": company_name,
        "created_at": created_at.isoformat()
    }
    await redis_client.lpush("dazl:jobs", json.dumps(job))
    
    return HTMLResponse(SUCCESS_HTML.format(request_id=request_id))

# API endpoints for Ziggy/Hermes
@app.get("/api/jobs")
async def get_pending_jobs(authorization: str = None):
    """Get pending jobs for processing"""
    if authorization != f"Bearer {API_SECRET}":
        raise HTTPException(status_code=401, detail="Unauthorized")
    
    # Get up to 10 jobs
    jobs = []
    for _ in range(10):
        job_data = await redis_client.rpop("dazl:jobs")
        if not job_data:
            break
        jobs.append(json.loads(job_data))
    
    return {"jobs": jobs}

@app.post("/api/results/{request_id}")
async def submit_results(request_id: str, results: LeadResult, authorization: str = None):
    """Submit research results"""
    if authorization != f"Bearer {API_SECRET}":
        raise HTTPException(status_code=401, detail="Unauthorized")
    
    async with db_pool.acquire() as conn:
        await conn.execute("""
            UPDATE requests 
            SET results = $1, status = 'complete', completed_at = NOW()
            WHERE id = $2
        """, json.dumps(results.leads), request_id)
    
    return {"success": True}

@app.get("/api/status/{request_id}")
async def get_status(request_id: str):
    """Check request status"""
    async with db_pool.acquire() as conn:
        row = await conn.fetchrow(
            "SELECT status, results, created_at, completed_at FROM requests WHERE id = $1",
            request_id
        )
    
    if not row:
        raise HTTPException(status_code=404, detail="Request not found")
    
    return {
        "status": row["status"],
        "results": json.loads(row["results"]) if row["results"] else None,
        "created_at": row["created_at"].isoformat() if row["created_at"] else None,
        "completed_at": row["completed_at"].isoformat() if row["completed_at"] else None
    }

# Health check
@app.get("/health")
async def health():
    return {"status": "ok", "timestamp": datetime.utcnow().isoformat()}

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
