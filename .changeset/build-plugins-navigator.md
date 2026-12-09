---
"@caravan/build-plugins": patch
---

`provideNavigator()` no longer hides the browser's real `navigator` in bundled code. Its top-level `var navigator` was hoisted across the whole module, so the `typeof navigator === 'undefined'` guard was always true and every bundle used the Node stand-in, even in browsers. Bundles now use `globalThis.navigator` when it exists and fall back to the stand-in only when there isn't one. This is what made Ledger WebHID report "browser not supported" in Chrome.
