/**
 * Consume the connection error Chrome attaches to a closed `Port`.
 *
 * When a port is closed by the other end — or was never really accepted, because
 * the receiving context (the offscreen turn host, a provider extension's worker)
 * was not there — Chrome records
 * `Could not establish connection. Receiving end does not exist.` in
 * `chrome.runtime.lastError`, timed to the `onDisconnect` listener. If nothing
 * reads it inside that listener, Chrome logs
 * `Unchecked runtime.lastError: …` against the page that opened the port. That
 * is noise, not a bug report: every port in this extension is expected to come
 * and go (the host is created on demand, a provider's worker idles out), and the
 * reconnect logic already handles it.
 *
 * Reading the property is what clears it, so the listener must call this
 * synchronously — not in a `setTimeout`, and not only on the paths it cares
 * about. The message is returned so a caller can decide whether the reason is
 * worth a debug line.
 */
export function consumePortError(): string | undefined {
  if (typeof chrome === 'undefined') return undefined;
  const error = chrome.runtime?.lastError as { message?: string } | undefined;
  return error?.message;
}
