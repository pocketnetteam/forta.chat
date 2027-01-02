/**
 * The keys a PIN has opened, carried over a reload of the page when the PIN
 * opens other accounts than the page was running with. In memory only, given
 * out once, for half a minute.
 */
const LIFETIME_MS = 30_000;
const MAX_LENGTH = 100_000;

function createLockTicket(now = Date.now) {
  /** @type {{ value: string, until: number } | null} */
  let held = null;
  let timer = null;

  const clear = () => {
    clearTimeout(timer);
    held = null;
  };

  return {
    put(value) {
      clear();
      if (typeof value !== "string" || !value || value.length > MAX_LENGTH) return false;
      held = { value, until: now() + LIFETIME_MS };
      timer = setTimeout(clear, LIFETIME_MS);
      timer.unref?.();
      return true;
    },
    take() {
      const ticket = held;
      clear();
      return ticket && now() < ticket.until ? ticket.value : null;
    },
  };
}

module.exports = { createLockTicket };
