---
"@caravan/wallets": minor
"caravan-coordinator": minor
---

Set up a Ledger without leaving the app. New `LedgerSetupDevice` checks that the device is genuine, installs or updates the Bitcoin app for the network, and reports firmware and app status, all in one connection. A device that fails the genuine check throws a `LedgerNotGenuine` `LedgerError` and nothing is installed. `LedgerGenuineCheck`, `LedgerInstallBitcoinApp` and `LedgerGetDeviceInfo` run the steps on their own.

These interactions use Ledger's servers (`https://manager.api.live.ledger.com` and `wss://scriptrunner.api.live.ledger.com`). They can't update firmware; `firmwareUpdate` says when users need Ledger Wallet for that.

Ledger errors now have clearer messages for a full device, firmware that's too old, Ledger's servers being unreachable, and a device that hasn't been set up.

In the coordinator, the Ledger option when adding a key has a new "Check & set up Ledger" button that runs this, with install progress and a notice when a firmware update is available.
