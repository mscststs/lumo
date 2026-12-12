/**
 * The generated worker copy, as emitted by `lib/build/worker-copy-plugin.ts`.
 *
 * Values are `{ menu, notification }` per locale tag, derived from
 * `i18n/locales/*.json` at build time. Typed loosely here because the *shape* is
 * owned by `lib/platform/worker-copy.ts`, which validates it against the
 * canonical English bundle instead of a hand-written parallel type.
 */
declare module 'virtual:lumo-worker-copy' {
  export const locales: Record<string, unknown>;
}
