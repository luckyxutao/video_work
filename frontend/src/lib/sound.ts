// Completion cue: a short "滴" beep synthesized with the Web Audio API.

let context: AudioContext | null = null

function getContext(): AudioContext | null {
  if (typeof window === "undefined") return null
  if (!context) {
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext
    if (!Ctor) return null
    context = new Ctor()
  }
  return context
}

/** Create/resume the shared AudioContext while a user gesture is active. */
export function primeSound(): void {
  const ctx = getContext()
  if (ctx?.state === "suspended") {
    void ctx.resume().catch(() => {})
  }
}

/** Play one short beep; silently no-op when audio is unavailable/blocked. */
export function playFinishedBeep(): void {
  const ctx = getContext()
  if (!ctx) return

  const beep = () => {
    const now = ctx.currentTime
    const oscillator = ctx.createOscillator()
    const gain = ctx.createGain()
    oscillator.type = "sine"
    oscillator.frequency.value = 1000
    gain.gain.setValueAtTime(0.0001, now)
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.012)
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16)
    oscillator.connect(gain)
    gain.connect(ctx.destination)
    oscillator.start(now)
    oscillator.stop(now + 0.18)
  }

  if (ctx.state === "suspended") {
    void ctx.resume().then(beep).catch(() => {})
  } else if (ctx.state === "running") {
    beep()
  }
}
