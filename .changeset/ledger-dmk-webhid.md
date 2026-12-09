---
"@caravan/wallets": major
---

Ledger interactions now use Ledger's Device Management Kit over WebHID instead of the deprecated LedgerJS packages over WebUSB/U2F. This fixes WebUSB `transfer` failures on Windows, adds support for the Nano Gen5, and opens the device once per interaction instead of 6–7 times.

**Breaking changes**

- Requires a desktop Chromium-based browser with WebHID (Chrome, Edge, Brave). Firefox (U2F) and Safari are no longer supported for Ledger.
- Requires the Ledger Bitcoin app 2.1.0 or later. Older ("legacy") Bitcoin apps are rejected with an "update your Bitcoin app" error. On testnet, regtest and signet the "Bitcoin Test" app is used.
- Removed `LedgerSignMultisigTransaction` (the legacy `signP2SHTransaction` path). `SignMultisigTransaction` with `LEDGER` or `LEDGER_V2` now returns `LedgerV2SignMultisigTransaction`, which needs a `walletConfig` with every cosigner's xpub; without one it returns an `UnsupportedInteraction`.
- Removed `LedgerInteraction.withTransport`, `withApp`, `closeTransport`, `setAppVersion` and `isLegacyApp`, `LedgerBitcoinInteraction.isAppSupported`, `isLegacySupported` and `isV2Supported`, `LedgerBitcoinV2WithRegistrationInteraction.policyId`, and the `AppAndVersion` type. Subclasses use `withSession` / `withBitcoinApp` instead.
- `MultisigWalletPolicy.toLedgerPolicy()` returns a plain `{ name, descriptorTemplate, keys }` object instead of a `ledger-bitcoin` `WalletPolicy`. Existing policy HMACs remain valid.
- `LedgerSignatures` is now `{ inputIndex, pubkey, signature }`.
- `LedgerExportExtendedPublicKey` always returns `{ xpub, rootFingerprint }`.
- Device errors are thrown as the new `LedgerError`, which has a user-facing `message`, the Device Management Kit error `tag` and, when available, the numeric APDU `statusCode` (e.g. `0x6985` for a rejection on the device).

**Other changes**

- Only one Ledger interaction can talk to the device at a time; a concurrent `run()` (e.g. a double-click) rejects with a `LedgerBusy` `LedgerError`.
- New optional `onDeviceInteraction` listener on Ledger interactions reports device prompts such as `"unlock-device"`, `"confirm-open-app"`, `"verify-address"`, `"register-wallet"` and `"sign-transaction"`.
- `LedgerGetMetadata` reports the correct model for every current Ledger device.
- `LedgerConfirmMultisigAddress` exposes `bip32Path`.
- `ExportPublicKey`, `SignMessage` and the other factories pass the network to Ledger interactions and accept `LEDGER_V2` as an alias of `LEDGER`.
- The Device Management Kit is bundled and only loaded the first time a Ledger interaction runs, so importing `@caravan/wallets` doesn't load it.
