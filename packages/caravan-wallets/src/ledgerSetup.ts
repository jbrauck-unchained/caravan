/**
 * Ledger device setup without leaving the app: check that the device is
 * genuine, install or update the Bitcoin app, and report firmware status.
 *
 * These interactions use Ledger's servers
 * (`https://manager.api.live.ledger.com` and
 * `wss://scriptrunner.api.live.ledger.com`), so a page with a Content
 * Security Policy must allow both in `connect-src`. The device asks the user
 * to allow a secure connection to Ledger before the servers can talk to it.
 *
 * They can't update firmware (the DMK has no supported action for it) or
 * set a PIN or recovery phrase, which only happens on the device itself.
 * `LedgerDeviceInfo.firmwareUpdate` tells you when to send users to Ledger
 * Wallet for a firmware update.
 *
 * The following API classes are implemented:
 *
 * * LedgerSetupDevice
 * * LedgerGenuineCheck
 * * LedgerInstallBitcoinApp
 * * LedgerGetDeviceInfo
 */
import { ACTIVE, INFO, PENDING, WARNING } from "./interaction";
import { LedgerInteraction } from "./ledger";
import {
  LEDGER_ERROR_TAGS,
  type LedgerAppInfo,
  type LedgerDeviceInfo,
  LedgerError,
  type LedgerInstallProgressListener,
  type LedgerInstallResult,
  type LedgerSession,
  bitcoinAppsForNetwork,
} from "./ledgerUtils";

export { bitcoinAppsForNetwork } from "./ledgerUtils";
export type {
  LedgerAppVersion,
  LedgerDeviceInfo,
  LedgerInstallProgress,
  LedgerInstallProgressListener,
  LedgerInstallResult,
} from "./ledgerUtils";

/** Steps reported by `LedgerSetupDevice.onStep`, in order. */
export const LEDGER_SETUP_STEPS = {
  GENUINE_CHECK: "genuine-check",
  INSTALL_APP: "install-app",
  DEVICE_INFO: "device-info",
} as const;

export type LedgerSetupStep =
  (typeof LEDGER_SETUP_STEPS)[keyof typeof LEDGER_SETUP_STEPS];

export interface LedgerSetupResult {
  /** Always `true`: a device that fails the check throws instead. */
  isGenuine: true;
  /** Apps installed or updated by this run. */
  installed: LedgerAppInfo[];
  /** Apps that were already installed and up to date. */
  alreadyInstalled: string[];
  /** Device status after the install. */
  device: LedgerDeviceInfo;
  /**
   * Newer firmware version available, or `null`. Firmware can only be
   * updated with Ledger Wallet.
   */
  firmwareUpdate: string | null;
}

const NOT_GENUINE_MESSAGE =
  "This Ledger failed Ledger's genuine check. Don't use it to store bitcoin, and contact Ledger support.";

/**
 * Base class for setup interactions. They talk to Ledger's servers and
 * close any app open on the device, unlike `LedgerBitcoinInteraction`s.
 */
export class LedgerSetupInteraction extends LedgerInteraction {
  /**
   * Adds `pending` messages at the `info` level about allowing the secure
   * connection (`ledger.setup.secure`), open apps being closed
   * (`ledger.setup.dashboard`) and setting up a new device first
   * (`ledger.setup.onboarding`), and an `active` message about keeping the
   * device connected (`ledger.setup.active`).
   */
  messages() {
    const messages = super.messages();
    messages.push({
      state: PENDING,
      level: INFO,
      text: "If your Ledger is new, set it up on the device first: choose a PIN and write down the recovery phrase.",
      code: "ledger.setup.onboarding",
    });
    messages.push({
      state: PENDING,
      level: INFO,
      text: "Any app open on your Ledger will be closed.",
      code: "ledger.setup.dashboard",
    });
    messages.push({
      state: PENDING,
      level: INFO,
      text: "Your Ledger will ask you to allow a secure connection to Ledger. Approve it on the device.",
      code: "ledger.setup.secure",
    });
    messages.push({
      state: ACTIVE,
      level: INFO,
      text: "Keep your Ledger connected and unlocked until this finishes.",
      code: "ledger.setup.active",
    });
    return messages;
  }
}

/**
 * Returns the device's firmware version, its installed apps and any
 * available firmware or app updates.
 *
 * @example
 * import {LedgerGetDeviceInfo} from "@caravan/wallets";
 * const info = await new LedgerGetDeviceInfo().run();
 * console.log(info);
 * {
 *   model: "Ledger Nano S Plus",
 *   firmwareVersion: "1.4.0",
 *   firmwareUpdate: "1.5.0",
 *   apps: [{ name: "Bitcoin Test", version: "2.4.1", update: null }],
 * }
 */
export class LedgerGetDeviceInfo extends LedgerSetupInteraction {
  async run(): Promise<LedgerDeviceInfo> {
    return this.withSession((session) => session.getDeviceInfo());
  }
}

/**
 * Asks Ledger's servers whether the device is genuine.
 *
 * Resolves with `{ isGenuine: false }` rather than throwing when the check
 * fails, so callers decide how to warn the user.
 *
 * @example
 * import {LedgerGenuineCheck} from "@caravan/wallets";
 * const { isGenuine } = await new LedgerGenuineCheck().run();
 */
export class LedgerGenuineCheck extends LedgerSetupInteraction {
  async run(): Promise<{ isGenuine: boolean }> {
    return this.withSession(async (session) => ({
      isGenuine: await session.genuineCheck(),
    }));
  }
}

/**
 * Installs the Bitcoin app for `network` ("Bitcoin" for mainnet or an
 * unknown network, "Bitcoin Test" for test networks), or updates it to the
 * latest version.
 *
 * @example
 * import {LedgerInstallBitcoinApp} from "@caravan/wallets";
 * const interaction = new LedgerInstallBitcoinApp({
 *   network: Network.TESTNET,
 *   onProgress: ({ appName, progress }) => console.log(appName, progress),
 * });
 * const { installed, alreadyInstalled } = await interaction.run();
 */
export class LedgerInstallBitcoinApp extends LedgerSetupInteraction {
  network?: string | null;

  onProgress?: LedgerInstallProgressListener;

  constructor({
    network,
    onProgress,
  }: {
    network?: string | null;
    onProgress?: LedgerInstallProgressListener;
  } = {}) {
    super();
    this.network = network;
    this.onProgress = onProgress;
  }

  /**
   * Adds a `pending` message at the `info` level about installs taking a
   * while (`ledger.setup.install`).
   */
  messages() {
    const messages = super.messages();
    messages.push({
      state: PENDING,
      level: INFO,
      text: "Installing an app can take a minute.",
      code: "ledger.setup.install",
    });
    return messages;
  }

  async run(): Promise<LedgerInstallResult> {
    return this.withSession((session) => this.install(session));
  }

  protected install(session: LedgerSession) {
    return session.installOrUpdateApps(
      bitcoinAppsForNetwork(this.network),
      this.onProgress
    );
  }
}

/**
 * Gets a Ledger ready to use, in one connection:
 *
 * 1. Checks that the device is genuine. If it isn't, throws a
 *    `LedgerError` tagged `LedgerNotGenuine` and installs nothing.
 * 2. Installs the Bitcoin app for `network`, or updates it to the latest
 *    version.
 * 3. Reads the device's firmware and app status.
 *
 * `onStep` is called as each step starts and `onProgress` during installs.
 * When `firmwareUpdate` isn't `null`, tell the user to update the firmware
 * with Ledger Wallet.
 *
 * @example
 * import {LedgerSetupDevice} from "@caravan/wallets";
 * const interaction = new LedgerSetupDevice({
 *   network: Network.MAINNET,
 *   onStep: (step) => console.log(step),
 *   onProgress: ({ appName, progress }) => console.log(appName, progress),
 * });
 * interaction.onDeviceInteraction = (prompt) => console.log(prompt);
 * const result = await interaction.run();
 * console.log(result);
 * {
 *   isGenuine: true,
 *   installed: [{ name: "Bitcoin", version: "2.4.1" }],
 *   alreadyInstalled: [],
 *   device: { model: "Ledger Flex", firmwareVersion: "1.4.0", ... },
 *   firmwareUpdate: null,
 * }
 */
export class LedgerSetupDevice extends LedgerInstallBitcoinApp {
  onStep?: (step: LedgerSetupStep) => void;

  constructor({
    network,
    onProgress,
    onStep,
  }: {
    network?: string | null;
    onProgress?: LedgerInstallProgressListener;
    onStep?: (step: LedgerSetupStep) => void;
  } = {}) {
    super({ network, onProgress });
    this.onStep = onStep;
  }

  /**
   * Adds a `pending` message at the `warning` level that a device failing
   * the genuine check won't be changed (`ledger.setup.genuine`).
   */
  messages() {
    const messages = super.messages();
    messages.push({
      state: PENDING,
      level: WARNING,
      text: "If your Ledger fails the genuine check, nothing is installed on it and you shouldn't use it.",
      code: "ledger.setup.genuine",
    });
    return messages;
  }

  async run(): Promise<LedgerSetupResult> {
    return this.withSession(async (session) => {
      this.onStep?.(LEDGER_SETUP_STEPS.GENUINE_CHECK);
      const isGenuine = await session.genuineCheck();
      if (!isGenuine) {
        throw new LedgerError({
          tag: LEDGER_ERROR_TAGS.NOT_GENUINE,
          message: NOT_GENUINE_MESSAGE,
        });
      }

      this.onStep?.(LEDGER_SETUP_STEPS.INSTALL_APP);
      const { installed, alreadyInstalled } = await this.install(session);

      this.onStep?.(LEDGER_SETUP_STEPS.DEVICE_INFO);
      const device = await session.getDeviceInfo();

      return {
        isGenuine: true as const,
        installed,
        alreadyInstalled,
        device,
        firmwareUpdate: device.firmwareUpdate,
      };
    });
  }
}
