/** Feedback is optional: a browser can expose the API but suppress the pulse. */
export function vibrateTouch(duration: number): boolean {
  if (typeof navigator.vibrate !== 'function') return false;
  try { navigator.vibrate(duration); } catch { /* Feedback must not interrupt the action. */ }
  return true;
}

export function enableNativeHapticSwitch(input: HTMLInputElement | null) {
  if (input && typeof navigator.vibrate !== 'function' && 'switch' in input && /iPhone/.test(navigator.userAgent)) {
    input.setAttribute('switch', '');
  }
}
