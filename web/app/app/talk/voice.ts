'use client'
// #2591 row 4 (voice): the browser's own speech recognition turns what the person says into words in the message box.
// The words wait there for Send like typed ones, so speaking never sends anything by itself. dazl receives no audio and
// no model is paid to hear it; a browser without speech recognition shows no microphone at all.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { voiceTrouble } from './talk-words'

interface Recognition {
  lang: string; interimResults: boolean; continuous: boolean; maxAlternatives: number
  start(): void; stop(): void; abort(): void
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
}
type RecognitionClass = new () => Recognition
// Chromium and Safari still name it webkitSpeechRecognition.
const recognition = (): RecognitionClass | null => {
  const w = window as unknown as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

type Voice = { state: 'none' | 'ready' | 'listening'; trouble: string; toggle: () => void }
const unchanging = () => () => {}

export function useVoice(onWords: (words: string) => void): Voice {
  // No microphone in the server render, which has no window, nor in the first client render, which must match it.
  const can = useSyncExternalStore(unchanging, () => recognition() !== null, () => false)
  const [listening, setListening] = useState(false)
  const [trouble, setTrouble] = useState('')
  const live = useRef<Recognition | null>(null)
  const words = useRef(onWords)
  useEffect(() => { words.current = onWords }, [onWords])
  useEffect(() => () => { live.current?.abort(); live.current = null }, [])
  const toggle = useCallback(() => {
    if (live.current) { live.current.stop(); return }
    const Class = recognition()
    if (!Class) return
    const r = new Class()
    // The person's own language, as their browser names it: what they say is often not the language of the page.
    r.lang = navigator.language
    r.interimResults = false; r.continuous = false; r.maxAlternatives = 1
    r.onresult = e => {
      const said = Array.from(e.results, alt => alt[0]?.transcript ?? '').join(' ').replace(/\s+/g, ' ').trim()
      if (said) words.current(said)
    }
    r.onerror = e => setTrouble(voiceTrouble(e.error))
    r.onend = () => { live.current = null; setListening(false) }
    live.current = r; setTrouble(''); setListening(true)
    try { r.start() } catch { live.current = null; setListening(false); setTrouble(voiceTrouble('start')) }
  }, [])
  return { state: !can ? 'none' : listening ? 'listening' : 'ready', trouble, toggle }
}
