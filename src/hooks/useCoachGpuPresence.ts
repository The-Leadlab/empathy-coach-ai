import { useEffect } from "react";
import { coolCoachLlm, warmCoachLlm } from "@/lib/warmCoachLlm";

/**
 * Turn the RunPod coach GPU on while this page is open; turn it off when the
 * user leaves the site (pagehide / unmount). Brief tab switches stay warm.
 */
export function useCoachGpuPresence(enabled = true) {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    warmCoachLlm("presence_open");

    const onPageHide = () => coolCoachLlm("pagehide");
    const onVisible = () => {
      if (document.visibilityState === "visible") warmCoachLlm("tab_visible");
    };

    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisible);
      coolCoachLlm("presence_unmount");
    };
  }, [enabled]);
}
