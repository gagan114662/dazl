'use client'

import Image from 'next/image'
import { useState } from 'react'
import stories from '../content/landing-story.json'

// Editorial examples only. No account data, search request, inference or send.
export default function SourceStory() {
  const [index, setIndex] = useState(0)
  const [showEmail, setShowEmail] = useState(false)
  const story = stories[index]
  function move(step: number) {
    setShowEmail(false)
    setIndex(i => (i + step + stories.length) % stories.length)
  }
  return (
    <figure className="front-stage" id="examples" aria-label="Example searches">
      <Image key={story.image} className="front-shot" src={story.image} alt="" fill unoptimized loading="eager" fetchPriority="high" />
      <div className="front-sheet">
        <div className="front-tools">
          <span>Example search</span>
          <button type="button" aria-label="Previous example" onClick={() => move(-1)}>
            <svg width="19" height="19" viewBox="0 0 20 20" aria-hidden="true"><path d="M17 10H3m6-6-6 6 6 6"/></svg>
          </button>
          <span className="front-index">{index + 1} / {stories.length}</span>
          <button type="button" aria-label="Next example" onClick={() => move(1)}>
            <svg width="19" height="19" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10h14m-6-6 6 6-6 6"/></svg>
          </button>
        </div>
        <div aria-live="polite" aria-atomic="true" id="story-detail">
          <div className="front-brief">{story.query}</div>
          <div className="front-fact">
            <strong>{story.publisher}</strong>
            <time dateTime={story.date}>{story.published}</time>
          </div>
          {showEmail ? <p>{story.message}</p> : <blockquote cite={story.url}>“{story.quote}”</blockquote>}
        </div>
        <div className="front-links">
          <a href={story.url} target="_blank" rel="noopener noreferrer">View source <span aria-hidden="true">↗</span></a>
          <button type="button" aria-controls="story-detail" aria-expanded={showEmail} aria-label="Sample email" onClick={() => setShowEmail(open => !open)}>
            {showEmail ? 'Back to quote' : 'Sample email'} <span aria-hidden="true">{showEmail ? '←' : '→'}</span>
          </button>
        </div>
      </div>
    </figure>
  )
}
