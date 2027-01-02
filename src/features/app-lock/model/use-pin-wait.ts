import { computed, onScopeDispose, ref } from "vue";

/** The countdown after too many wrong PINs. */
export function usePinWait() {
  const until = ref(0);
  const now = ref(0);
  let timer: ReturnType<typeof setInterval> | undefined;

  const tick = (): void => {
    now.value = performance.now();
    if (now.value >= until.value) clearInterval(timer);
  };
  function start(ms: number): void {
    clearInterval(timer);
    now.value = performance.now();
    until.value = now.value + ms;
    if (ms > 0) timer = setInterval(tick, 250);
  }
  onScopeDispose(() => clearInterval(timer));

  const secondsLeft = computed(() => Math.max(0, Math.ceil((until.value - now.value) / 1000)));
  return {
    start,
    isWaiting: computed(() => secondsLeft.value > 0),
    /** 0:07, 14:59, 1:00:00 */
    timeLeft: computed(() => {
      const s = secondsLeft.value;
      const parts = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60];
      const shown = parts[0] > 0 ? parts : parts.slice(1);
      return shown.map((n, i) => (i === 0 ? String(n) : String(n).padStart(2, "0"))).join(":");
    }),
  };
}
