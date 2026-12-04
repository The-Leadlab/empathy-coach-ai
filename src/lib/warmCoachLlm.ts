/**
 * Presence-driven RunPod scale: warm (workers.min=1) while someone is on the site,
 * cool (workers.min=0) when they leave so the endpoint can drain to zero.
 */
let lastWarmAt = 0;
let lastCoolAt = 0;
const WARM_COOLDOWN_MS = 45_000;
const COOL_COOLDOWN_MS = 15_000;

export type WarmCoachResult = {
  provider?: string;
  alreadyWarm?: boolean;
  warming?: boolean;
  workersMin?: number;
  cooling?: boolean;
  ok?: boolean;
};

async function postCoachMode(
  mode: "warm" | "cool",
  reason: string,
): Promise<WarmCoachResult | null> {
  try {
    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, reason }),
      keepalive: true,
    });
    if (!res.ok) return null;
    return (await res.json()) as WarmCoachResult;
  } catch {
    return null;
  }
}

export function warmCoachLlm(reason = "journey"): void {
  if (typeof window === "undefined") return;
  const now = Date.now();
  if (now - lastWarmAt < WARM_COOLDOWN_MS) return;
  lastWarmAt = now;
  void postCoachMode("warm", reason);
}

/** Same warm kick, but returns the API payload (for live-model toasts). */
export async function warmCoachLlmStatus(reason = "journey"): Promise<WarmCoachResult | null> {
  if (typeof window === "undefined") return null;
  lastWarmAt = Date.now();
  return postCoachMode("warm", reason);
}

/** Drop forced warm worker when the user leaves the site / closes the tab. */
export function coolCoachLlm(reason = "leave"): void {
  if (typeof window === "undefined") return;
  const now = Date.now();
  if (now - lastCoolAt < COOL_COOLDOWN_MS) return;
  lastCoolAt = now;
  void postCoachMode("cool", reason);
}
