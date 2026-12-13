#!/usr/bin/env python3
"""
Dazl Job Worker
Polls Redis for lead research jobs and processes them using Hermes/web research
"""
import asyncio
import json
import os
import sys
import logging
from datetime import datetime
import redis.asyncio as redis
import asyncpg
import httpx

logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)

# Configuration
DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://localhost/dazl")
REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")
HERMES_API = os.getenv("HERMES_API", "http://localhost:4190")  # Local Hermes API

async def research_leads(offer: str, company_name: str = None) -> list[dict]:
    """
    Research leads based on the offer description.
    Uses web search to find companies with buying signals.
    """
    # Build search queries based on the offer
    queries = []
    
    # Extract key terms from offer
    offer_lower = offer.lower()
    
    # Determine industry/vertical
    if any(word in offer_lower for word in ['software', 'saas', 'app', 'platform']):
        queries.append(f"startup hiring {offer.split()[0]} 2024")
        queries.append(f"company raised funding {offer.split()[0]}")
    elif any(word in offer_lower for word in ['marketing', 'agency', 'ads']):
        queries.append("startup hiring marketing manager 2024")
        queries.append("company launched new product needs marketing")
    elif any(word in offer_lower for word in ['design', 'ui', 'ux']):
        queries.append("startup hiring designer 2024")
        queries.append("company rebranding 2024")
    else:
        queries.append(f"{offer.split()[:3]} hiring 2024")
        queries.append(f"company needs {offer.split()[:2]} service")
    
    leads = []
    
    async with httpx.AsyncClient(timeout=30) as client:
        for query in queries[:3]:  # Limit to 3 queries
            try:
                # Use DuckDuckGo or similar for search
                # This is a placeholder - in production, use proper search API
                response = await client.get(
                    "https://api.duckduckgo.com/",
                    params={"q": query, "format": "json", "no_html": 1}
                )
                
                if response.status_code == 200:
                    data = response.json()
                    # Parse results and extract lead info
                    # This is simplified - real implementation would parse more thoroughly
                    for result in data.get("RelatedTopics", [])[:5]:
                        if isinstance(result, dict) and result.get("Text"):
                            leads.append({
                                "company_name": result.get("Text", "")[:100],
                                "signal_type": "web_mention",
                                "signal_source": result.get("FirstURL", ""),
                                "signal_date": datetime.now().strftime("%Y-%m-%d"),
                                "confidence_score": 0.6
                            })
            except Exception as e:
                logger.error(f"Search error for query '{query}': {e}")
    
    return leads[:10]  # Return top 10 leads

async def process_job(job: dict, db_pool, redis_client) -> bool:
    """Process a single lead research job"""
    request_id = job["request_id"]
    email = job["email"]
    offer = job["offer"]
    company_name = job.get("company_name", "")
    
    logger.info(f"Processing job {request_id} for {email}")
    
    try:
        # Update status to processing
        async with db_pool.acquire() as conn:
            await conn.execute(
                "UPDATE requests SET status = 'processing' WHERE id = $1",
                request_id
            )
        
        # Do the research
        leads = await research_leads(offer, company_name)
        
        # Save results
        async with db_pool.acquire() as conn:
            await conn.execute("""
                UPDATE requests 
                SET results = $1, status = 'complete', completed_at = NOW()
                WHERE id = $2
            """, json.dumps(leads), request_id)
        
        logger.info(f"Completed job {request_id}: found {len(leads)} leads")
        
        # TODO: Send email notification to user
        
        return True
        
    except Exception as e:
        logger.error(f"Error processing job {request_id}: {e}")
        async with db_pool.acquire() as conn:
            await conn.execute(
                "UPDATE requests SET status = 'failed' WHERE id = $1",
                request_id
            )
        return False

async def worker_loop():
    """Main worker loop - polls Redis for jobs"""
    logger.info("Starting Dazl worker...")
    
    db_pool = await asyncpg.create_pool(DATABASE_URL, min_size=2, max_size=10)
    redis_client = redis.from_url(REDIS_URL)
    
    logger.info("Connected to database and Redis")
    
    while True:
        try:
            # Block-pop a job from the queue (timeout 5 seconds)
            result = await redis_client.brpop("dazl:jobs", timeout=5)
            
            if result:
                _, job_data = result
                job = json.loads(job_data)
                await process_job(job, db_pool, redis_client)
            
        except redis.ConnectionError as e:
            logger.error(f"Redis connection error: {e}")
            await asyncio.sleep(5)
        except Exception as e:
            logger.error(f"Worker error: {e}")
            await asyncio.sleep(1)

if __name__ == "__main__":
    asyncio.run(worker_loop())
