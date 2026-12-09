import { defineConfig } from "tsup";
import { nodeModulesPolyfillPlugin } from "esbuild-plugins-node-modules-polyfill";
import { provideNavigator, provideSelf } from "@caravan/build-plugins";

export default defineConfig({
  // This is a browser library. Resolving bundled packages with browser
  // conditions keeps Node-only code (e.g. `ws`, Node `crypto` shims pulled
  // in by the Ledger DMK) out of the bundle.
  platform: "browser",
  esbuildPlugins: [
    nodeModulesPolyfillPlugin({
      modules: {
        process: false,
        util: true,
        crypto: true,
        buffer: true,
      },
    }),
    provideSelf(),
    provideNavigator(),
  ],
  // make sure that the bitbox-api package is not bundled
  external: ["bitbox-api"],
  // noExternal makes sure that certain packages are bundled
  // in the final package rather than independently installed.
  //
  // The Ledger Device Management Kit packages are bundled (and only loaded
  // when a Ledger interaction runs, see src/ledgerKit.ts) because they are
  // ESM-only or not loadable by Node's ESM resolver, and they pin peer
  // dependencies (rxjs 7.8.2, bitcoinjs-lib ^6) that would otherwise
  // conflict with consumers' dependency trees.
  noExternal: ["@caravan/psbt", /^@ledgerhq\/device-/, "rxjs", "bitcoinjs-lib"],
});
