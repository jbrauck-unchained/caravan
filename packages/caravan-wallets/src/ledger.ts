/**
 * This module provides classes for Ledger hardware wallets.
 *
 * Devices are reached over WebHID through Ledger's Device Management Kit
 * (DMK), so a desktop Chromium-based browser (Chrome, Edge, Brave) is
 * required, and the Ledger Bitcoin app must be version 2.1.0 or later.
 *
 * Every interaction opens one session to the device for the duration of
 * its `run()` and closes it afterwards. The DMK is loaded lazily (see
 * `ledgerKit.ts`) the first time an interaction runs.
 *
 * The base classes provided are `LedgerDashboardInteraction` and
 * `LedgerBitcoinInteraction` for interactions requiring being in the
 * Ledger dashboard vs. bitcoin app, respectively.
 *
 * The following API classes are implemented:
 *
 * * LedgerGetMetadata
 * * LedgerExportPublicKey
 * * LedgerExportExtendedPublicKey
 * * LedgerRegisterWalletPolicy
 * * LedgerConfirmMultisigAddress
 * * LedgerV2SignMultisigTransaction
 * * LedgerSignMessage
 */
import {
  bip32PathToSequence,
  hardenedBIP32Index,
  compressPublicKey,
  validateBIP32Path,
  addSignaturesToPSBT,
  BitcoinNetwork,
  validateHex,
  getPsbtVersionNumber,
  PsbtV2,
  ExtendedPublicKey,
} from "@caravan/bitcoin";
import type { SignMessageResult } from "@caravan/messages";

import { assertSignatureVerifies, wrapSdkError } from "./errors";
import {
  ACTIVE,
  PENDING,
  INFO,
  WARNING,
  ERROR,
  DirectKeystoreInteraction,
} from "./interaction";
import {
  LedgerError,
  type LedgerInteractionListener,
  type LedgerPartialSignature,
  type LedgerSession,
  normalizeLedgerSignature,
} from "./ledgerUtils";
import { MultisigWalletPolicy } from "./policy";
import { MultisigWalletConfig } from "./types";

export {
  LedgerError,
  LEDGER_ERROR_TAGS,
  MIN_LEDGER_BITCOIN_APP_VERSION,
} from "./ledgerUtils";
export type {
  LedgerInteractionListener,
  LedgerPartialSignature,
  LedgerSession,
  LedgerWalletPolicyData,
} from "./ledgerUtils";

/**
 * Constant defining Ledger interactions.
 */
export const LEDGER = "ledger";

/**
 * Kept for backwards compatibility. Ledger interactions no longer depend
 * on the Bitcoin app generation, so `LEDGER_V2` behaves exactly like
 * `LEDGER`.
 */
export const LEDGER_V2 = "ledger_v2";

/**
 * Constant representing the action of pushing the left button on a
 * Ledger device.
 */
export const LEDGER_LEFT_BUTTON = "ledger_left_button";

/**
 * Constant representing the action of pushing the right button on a
 * Ledger device.
 */
export const LEDGER_RIGHT_BUTTON = "ledger_right_button";

/**
 * Constant representing the action of pushing both buttons on a
 * Ledger device.
 */
export const LEDGER_BOTH_BUTTONS = "ledger_both_buttons";

type LedgerKitModule = typeof import("./ledgerKit");

let ledgerKitPromise: Promise<LedgerKitModule> | null = null;

/**
 * Load the DMK integration on first use. Keeping it out of the main module
 * means importing `@caravan/wallets` never evaluates the DMK.
 */
function loadLedgerKit(): Promise<LedgerKitModule> {
  if (!ledgerKitPromise) {
    ledgerKitPromise = import("./ledgerKit").catch((e) => {
      ledgerKitPromise = null;
      throw e;
    });
  }
  return ledgerKitPromise;
}

/**
 * Start downloading the DMK as soon as a Ledger interaction is created in
 * a browser that can use it. The browser only shows its device picker
 * shortly after a user gesture, so the first connection shouldn't have to
 * wait for the code to load after the click.
 */
function prefetchLedgerKit() {
  if (typeof navigator !== "undefined" && "hid" in navigator) {
    loadLedgerKit().catch(() => null);
  }
}

/**
 * Base class for interactions with Ledger hardware wallets.
 *
 * Subclasses must implement their own `run()` method. They should use
 * `withSession` (or `withBitcoinApp` from `LedgerBitcoinInteraction`) to
 * talk to the device. Nested calls reuse the same session, so a `run()`
 * connects to the device exactly once.
 *
 * Errors are not caught, so users of this class (and its subclasses)
 * should use `try...catch` as always. Device errors are thrown as
 * `LedgerError`.
 *
 * @example
 * import {LedgerInteraction} from "@caravan/wallets";
 * // Simple subclass
 *
 * class SimpleLedgerInteraction extends LedgerInteraction {
 *
 *   async run() {
 *     return this.withSession(async (session) => {
 *       return session.getMasterFingerprint();
 *     });
 *   }
 *
 * }
 *
 * // usage
 * const interaction = new SimpleLedgerInteraction();
 * interaction.onDeviceInteraction = (interaction) => console.log(interaction);
 * const result = await interaction.run();
 */
export class LedgerInteraction extends DirectKeystoreInteraction {
  /**
   * Optional listener called whenever the device is waiting for the user,
   * e.g. with `"unlock-device"`, `"confirm-open-app"`, `"verify-address"`,
   * `"register-wallet"` or `"sign-transaction"`.
   */
  onDeviceInteraction?: LedgerInteractionListener;

  private activeSession: LedgerSession | null = null;

  constructor() {
    super();
    prefetchLedgerKit();
  }

  /**
   * Subclasses must override this. Typed `any` so that subclasses can
   * return their own result types.
   */
  async run(): Promise<any> {
    throw new Error("Override the `run` method in this interaction.");
  }

  /**
   * Adds `pending` messages at the `info` level about ensuring the
   * device is plugged in and unlocked (`device.setup`) and selecting it
   * in the browser (`ledger.device.select`). Adds an `active` message at
   * the `info` level when communicating with the device (`device.active`).
   */
  messages() {
    const messages = super.messages();
    messages.push({
      state: PENDING,
      level: INFO,
      text: "Please plug in and unlock your Ledger.",
      code: "device.setup",
    });
    messages.push({
      state: PENDING,
      level: INFO,
      text: "The first time you connect, your browser will ask you to select your Ledger.",
      code: "ledger.device.select",
    });
    messages.push({
      state: ACTIVE,
      level: INFO,
      text: "Communicating with Ledger...",
      code: "device.active",
    });
    return messages;
  }

  /**
   * Run `callback` with an open session to the Ledger, connecting first
   * if needed. The session is closed when the outermost call finishes,
   * whether it succeeds or fails.
   */
  protected async withSession<T>(
    callback: (session: LedgerSession) => Promise<T>
  ): Promise<T> {
    if (this.activeSession) return callback(this.activeSession);

    const { openLedgerSession } = await loadLedgerKit();
    const session = await openLedgerSession({
      onInteraction: (interaction, step) =>
        this.onDeviceInteraction?.(interaction, step),
    });
    this.activeSession = session;
    try {
      return await callback(session);
    } finally {
      this.activeSession = null;
      await session.close();
    }
  }
}

/**
 * Base class for interactions which must occur when the Ledger device
 * is not in any app but in the dashboard.
 */
export class LedgerDashboardInteraction extends LedgerInteraction {
  /**
   * Adds `pending` and `active` messages at the `info` level urging
   * the user to be in the Ledger dashboard, not the bitcoin app
   * (`ledger.app.dashboard`).
   */
  messages() {
    const messages = super.messages();
    messages.push({
      state: PENDING,
      level: INFO,
      text: "Make sure you have the main Ledger dashboard open, NOT the Bitcoin app.",
      code: "ledger.app.dashboard",
    });
    messages.push({
      state: ACTIVE,
      level: INFO,
      text: "Make sure you have the main Ledger dashboard open, NOT the Bitcoin app.",
      code: "ledger.app.dashboard",
    });
    return messages;
  }
}

/**
 * Base class for interactions which must occur when the Ledger device
 * is open to the bitcoin app.
 */
export class LedgerBitcoinInteraction extends LedgerInteraction {
  /**
   * Adds `pending` and `active` messages at the `info` level urging
   * the user to be in the bitcoin app (`ledger.app.bitcoin`).
   */
  messages() {
    const messages = super.messages();
    messages.push({
      state: PENDING,
      level: INFO,
      text: "Then open the Bitcoin app (Bitcoin Test for testnet), or approve opening it on your Ledger when asked.",
      code: "ledger.app.bitcoin",
    });
    messages.push({
      state: ACTIVE,
      level: INFO,
      text: "Make sure you have opened the Bitcoin app (Bitcoin Test for testnet).",
      code: "ledger.app.bitcoin",
    });
    return messages;
  }

  /**
   * Like `withSession`, but first makes sure the right Bitcoin app is
   * open on the device ("Bitcoin" for mainnet, "Bitcoin Test" otherwise,
   * either one when `network` is unknown) and that it is version 2.1.0 or
   * later.
   */
  protected withBitcoinApp<T>(
    callback: (session: LedgerSession) => Promise<T>,
    network?: string | null
  ): Promise<T> {
    return this.withSession(async (session) => {
      await session.ensureBitcoinApp(network);
      return callback(session);
    });
  }
}

/**
 * Returns metadata about Ledger device.
 *
 * Includes model name, firmware & MCU versions.
 *
 * @example
 * import {LedgerGetMetadata} from "@caravan/wallets";
 * const interaction = new LedgerGetMetadata();
 * const result = await interaction.run();
 * console.log(result);
 * {
 *   spec: "Nano S Plus v1.4.2 (MCU v1.7)",
 *   model: "Nano S Plus",
 *   version: {
 *     major: "1",
 *     minor: "4",
 *     patch: "2",
 *     string: "1.4.2",
 *   },
 *   mcuVersion: {
 *     major: "1",
 *     minor: "7",
 *     string: "1.7",
 *   }
 * }
 *
 */
export class LedgerGetMetadata extends LedgerDashboardInteraction {
  async run() {
    return this.withSession(async (session) => {
      // GET VERSION (OS) command; only answered from the dashboard.
      const response = await session.sendApdu(
        Uint8Array.from([0xe0, 0x01, 0x00, 0x00, 0x00])
      );
      const [sw1, sw2] = response.statusCode;
      if (sw1 !== 0x90 || sw2 !== 0x00) {
        throw new LedgerError({
          tag: "LedgerNotInDashboard",
          errorCode: Buffer.from(response.statusCode).toString("hex"),
          message:
            "Close any open app so your Ledger shows its main dashboard, then try again.",
        });
      }
      const metadata = this.parseMetadata([
        ...response.data,
        ...response.statusCode,
      ]);
      // The DMK knows every current model (Nano S Plus, Stax, Flex, Nano
      // Gen5...), unlike the target-id table in `parseMetadata`.
      const model = session.deviceModel.productName.replace(/^Ledger /, "");
      return {
        ...metadata,
        model,
        spec: `${model} v${metadata.version.string} (MCU v${metadata.mcuVersion.string})`,
      };
    });
  }

  /**
   * Parses the binary data returned from the Ledger API call into a
   * metadata object.
   *
   */
  parseMetadata(response: any[]) {
    try {
      // From
      //
      //   https://github.com/LedgerHQ/ledger-live-common/blob/master/src/hw/getVersion.js
      //   https://github.com/LedgerHQ/ledger-live-common/blob/master/src/hw/getDeviceInfo.js
      //   https://git.xmr.pm/LedgerHQ/ledger-live-common/commit/9ffc75acfc7f1e9aa9101a32b3e7481770fb3b89

      const PROVIDERS = {
        "": 1,
        das: 2,
        club: 3,
        shitcoins: 4,
        ee: 5,
      };
      const ManagerAllowedFlag = 0x08;
      const PinValidatedFlag = 0x80;

      const byteArray = [...response];
      const data = byteArray.slice(0, byteArray.length - 2);
      const targetIdStr = Buffer.from(data.slice(0, 4));
      const targetId = targetIdStr.readUIntBE(0, 4);
      const seVersionLength = data[4];
      let seVersion = Buffer.from(
        data.slice(5, 5 + seVersionLength)
      ).toString();
      const flagsLength = data[5 + seVersionLength];
      let flags = Buffer.from(
        data.slice(
          5 + seVersionLength + 1,
          5 + seVersionLength + 1 + flagsLength
        )
      );

      const mcuVersionLength = data[5 + seVersionLength + 1 + flagsLength];
      let mcuVersion = Buffer.from(
        data.slice(
          7 + seVersionLength + flagsLength,
          7 + seVersionLength + flagsLength + mcuVersionLength
        )
      );
      if (mcuVersion[mcuVersion.length - 1] === 0) {
        mcuVersion = mcuVersion.slice(0, mcuVersion.length - 1);
      }

      let versionString = mcuVersion.toString();

      if (!seVersionLength) {
        seVersion = "0.0.0";
        flags = Buffer.allocUnsafeSlow(0);
        versionString = "";
      }

      /* eslint-disable @typescript-eslint/no-unused-vars, no-bitwise */
      const isOSU = seVersion.includes("-osu");
      const version = seVersion.replace("-osu", "");
      const m = seVersion.match(/([0-9]+.[0-9]+)(.[0-9]+)?(-(.*))?/);
      const [, majMin, , , providerName] = m || [];
      const providerId = PROVIDERS[providerName] || 1;
      const isBootloader = (targetId & 0xf0000000) !== 0x30000000;
      const flag = flags.length > 0 ? flags[0] : 0;
      const managerAllowed = Boolean(flag & ManagerAllowedFlag);
      const pin = Boolean(flag & PinValidatedFlag);
      /* eslint-enable */

      const [majorVersion, minorVersion, patchVersion] = (version || "").split(
        "."
      );
      const [mcuMajorVersion, mcuMinorVersion] = (versionString || "").split(
        "."
      );

      // https://gist.github.com/TamtamHero/b7651ffe6f1e485e3886bf4aba673348
      // +-----------------+------------+
      // |    FirmWare     | Target ID  |
      // +-----------------+------------+
      // | Nano S <= 1.3.1 | 0x31100002 |
      // | Nano S 1.4.x    | 0x31100003 |
      // | Nano S 1.5.x    | 0x31100004 |
      // |                 |            |
      // | Blue 2.0.x      | 0x31000002 |
      // | Blue 2.1.x      | 0x31000004 |
      // | Blue 2.1.x V2   | 0x31010004 |
      // |                 |            |
      // | Nano X          | 0x33000004 |
      // |                 |            |
      // | MCU,any version | 0x01000001 |
      // +-----------------+------------+
      //
      //  Order matters -- high to low minTargetId
      const MODEL_RANGES = [
        {
          minTargetId: 0x33000004,
          model: "Nano X",
        },
        {
          minTargetId: 0x31100002,
          model: "Nano S",
        },
        {
          minTargetId: 0x31100002,
          model: "Blue",
        },
        {
          minTargetId: 0x01000001,
          model: "MCU",
        },
      ];
      let model = "Unknown";
      if (targetId) {
        for (let i = 0; i < MODEL_RANGES.length; i++) {
          const range = MODEL_RANGES[i];
          if (targetId >= range.minTargetId) {
            model = range.model;
            break;
          }
        }
      }

      let spec = `${model} v${version} (MCU v${versionString})`;
      // if (pin) {
      //   spec += " w/PIN";
      // }

      return {
        spec,
        model,
        version: {
          major: majorVersion,
          minor: minorVersion,
          patch: patchVersion,
          string: version,
        },
        mcuVersion: {
          major: mcuMajorVersion,
          minor: mcuMinorVersion,
          string: versionString,
        },
        // pin,
      };
    } catch (e) {
      console.error(e);
      throw new Error("Unable to parse metadata from Ledger device.");
    }
  }
}

export interface LedgerDeviceError {
  text: string;
  code: string;
}

/**
 * Base class for interactions exporting information about an HD node
 * at a given BIP32 path.
 *
 * You may want to use `LedgerExportPublicKey` or
 * `LedgerExportExtendedPublicKey` directly.
 */
abstract class LedgerExportHDNode extends LedgerBitcoinInteraction {
  bip32Path: string;

  network?: BitcoinNetwork;

  bip32ValidationErrorMessage?: LedgerDeviceError;

  /**
   * Requires a valid BIP32 path to the node to export.
   *
   * @param {object} options - options argument
   * @param {string} bip32Path - the BIP32 path for the HD node
   * @param {string} [network] - selects the Bitcoin (mainnet) or Bitcoin
   * Test app; either is accepted when omitted
   */
  constructor({
    bip32Path,
    network,
  }: {
    bip32Path: string;
    network?: BitcoinNetwork;
  }) {
    super();
    this.bip32Path = bip32Path;
    this.network = network;
    const bip32PathError = validateBIP32Path(bip32Path);
    if (bip32PathError.length) {
      this.bip32ValidationErrorMessage = {
        text: bip32PathError,
        code: "ledger.bip32_path.path_error",
      };
    }
  }

  /**
   * Adds messages related to the warnings Ledger devices produce on various BIP32 paths.
   */
  messages() {
    const messages = super.messages();

    if (this.bip32ValidationErrorMessage) {
      messages.push({
        state: PENDING,
        level: ERROR,
        code: this.bip32ValidationErrorMessage.code,
        text: this.bip32ValidationErrorMessage.text,
      });
    }
    return messages;
  }

  /**
   * Returns whether or not the Ledger device will display a warning
   * to the user about an unusual BIP32 path.
   *
   * A "usual" BIP32 path is exactly 5 segments long.  The segments
   * have the following constraints:
   *
   * - Segment 1: Must be equal to `44'`
   * - Segment 2: Can have any value
   * - Segment 3: Must be between `0'` and `100'`
   * - Segment 4: Must be equal to `0`
   * - Segment 5: Must be between `0 and 50000`
   *
   * Any other kind of path is considered unusual and will trigger the
   * warning.
   */
  hasBIP32PathWarning() {
    // 0 -> 44'
    // 1 -> anything
    // 2 -> 0' - 100'
    // 3 -> 0
    // 4 -> 0 - 50000
    const indices = bip32PathToSequence(this.bip32Path);
    const hardened0 = hardenedBIP32Index(0);
    const hardened44 = hardenedBIP32Index(44);
    const hardened100 = hardenedBIP32Index(100);
    if (indices.length !== 5) {
      return true;
    }
    if (indices[0] !== hardened44) {
      return true;
    }
    if (indices[2] < hardened0 || indices[2] > hardened100) {
      return true;
    }
    if (indices[3] !== 0) {
      return true;
    }
    return indices[4] < 0 || indices[4] > 50000;
  }

  /**
   * Returns the root fingerprint of the device as 8 hex characters.
   */
  getXfp(): Promise<string> {
    return this.withBitcoinApp(
      (session) => session.getMasterFingerprint(),
      this.network
    );
  }
}

/**
 * Returns the public key at a given BIP32 path.
 *
 * @example
 * import {LedgerExportPublicKey} from "@caravan/wallets";
 * const interaction = new LedgerExportPublicKey({bip32Path: "m/48'/0'/0'/2'/0"});
 * const publicKey = await interaction.run();
 * console.log(publicKey);
 * // "03..."
 */
export class LedgerExportPublicKey extends LedgerExportHDNode {
  includeXFP: boolean;

  /**
   * @param {string} bip32Path - the BIP32 path for the HD node
   * @param {string} [network] - bitcoin network
   * @param {boolean} includeXFP - return xpub with root fingerprint concatenated
   */
  constructor({
    bip32Path,
    network,
    includeXFP = false,
  }: {
    bip32Path: string;
    network?: BitcoinNetwork;
    includeXFP?: boolean;
  }) {
    super({ bip32Path, network });
    this.includeXFP = includeXFP;
  }

  /**
   * Exports the compressed public key at `bip32Path` (displayed on the
   * device for confirmation), optionally with the root fingerprint.
   */
  async run() {
    return this.withBitcoinApp(async (session) => {
      const xpub = await session.getExtendedPublicKey(this.bip32Path, {
        checkOnDevice: true,
      });
      const publicKey = ExtendedPublicKey.fromBase58(xpub).pubkey;
      if (this.includeXFP) {
        const rootFingerprint = await session.getMasterFingerprint();
        return { rootFingerprint, publicKey };
      }
      return publicKey;
    }, this.network);
  }

  /**
   * Compress the given (uncompressed) public key.
   */
  parsePublicKey(publicKey?: string) {
    if (publicKey) {
      try {
        return compressPublicKey(publicKey);
      } catch (e) {
        console.error(e);
        throw new Error("Unable to compress public key from Ledger device.");
      }
    } else {
      throw new Error("Received no public key from Ledger device.");
    }
  }
}

/**
 * Class for wallet extended public key (xpub) interaction at a given BIP32 path.
 */
export class LedgerExportExtendedPublicKey extends LedgerExportHDNode {
  declare network: BitcoinNetwork;

  includeXFP: boolean;

  /**
   * @param {string} bip32Path path
   * @param {string} network bitcoin network
   * @param {boolean} includeXFP - kept for compatibility; the root
   * fingerprint is always returned
   */
  constructor({
    bip32Path,
    network,
    includeXFP = true,
  }: {
    bip32Path: string;
    network: BitcoinNetwork;
    includeXFP?: boolean;
  }) {
    super({ bip32Path, network });
    this.includeXFP = includeXFP;
  }

  /**
   * Retrieve extended public key (xpub) from Ledger device for a given BIP32 path
   * @example
   * import {LedgerExportExtendedPublicKey} from "@caravan/wallets";
   * const interaction = new LedgerExportExtendedPublicKey({network, bip32Path});
   * const {xpub, rootFingerprint} = await interaction.run();
   */
  async run(): Promise<{ xpub: string; rootFingerprint: string }> {
    return this.withBitcoinApp(async (session) => {
      const rootFingerprint = await session.getMasterFingerprint();
      const xpub = await session.getExtendedPublicKey(this.bip32Path, {
        checkOnDevice: true,
      });
      return { xpub, rootFingerprint };
    }, this.network);
  }
}

/**
 * Sign a Bitcoin Signed Message (BIP-137) with the cosigner key at
 * `bip32Path` on a Ledger device. Returns a canonical `SignMessageResult`.
 */
export class LedgerSignMessage extends LedgerBitcoinInteraction {
  bip32Path: string;

  message: string;

  pubkey: string;

  network?: BitcoinNetwork | null;

  bip32ValidationErrorMessage?: LedgerDeviceError;

  constructor({
    bip32Path,
    message,
    pubkey,
    network,
  }: {
    bip32Path: string;
    message: string;
    pubkey: string;
    network?: BitcoinNetwork | null;
  }) {
    super();

    this.bip32Path = bip32Path;
    this.message = message;
    this.pubkey = pubkey;
    this.network = network;

    const bip32PathError = validateBIP32Path(bip32Path);
    if (bip32PathError.length) {
      this.bip32ValidationErrorMessage = {
        text: bip32PathError,
        code: "ledger.bip32_path.path_error",
      };
    }
  }

  /**
   * Adds messages describing the signing flow.
   */
  messages() {
    const messages = super.messages();

    if (this.bip32ValidationErrorMessage) {
      messages.push({
        state: PENDING,
        level: ERROR,
        code: this.bip32ValidationErrorMessage.code,
        text: this.bip32ValidationErrorMessage.text,
      });
    }

    messages.push({
      state: ACTIVE,
      level: INFO,
      code: "ledger.sign",
      text: "Your Ledger will ask you to review and sign the message.",
      action: LEDGER_RIGHT_BUTTON,
    });

    return messages;
  }

  /**
   * Signs `this.message` with the key at `this.bip32Path` and returns the
   * canonical `SignMessageResult` shape.
   */
  async run(): Promise<SignMessageResult> {
    return this.withBitcoinApp(async (session) => {
      let signature: string;
      try {
        const vrs = await session.signMessage(this.bip32Path, this.message);
        signature = normalizeLedgerSignature(vrs);
      } catch (err) {
        throw wrapSdkError(LEDGER, err);
      }

      assertSignatureVerifies(LEDGER, {
        message: this.message,
        signature,
        pubkey: this.pubkey,
      });

      return {
        bip32Path: this.bip32Path,
        signature,
        pubkey: this.pubkey,
      };
    }, this.network);
  }
}

interface RegistrationConstructorArguments extends MultisigWalletConfig {
  policyHmac?: string;
}

/**
 * A base class for any interactions that need to interact with a registered wallet
 * by providing a base constructor that will generate the key origins and the policy
 * from a given braid as well as methods for registering and returning a policy hmac
 */
export abstract class LedgerBitcoinV2WithRegistrationInteraction extends LedgerBitcoinInteraction {
  walletPolicy: MultisigWalletPolicy;

  private policyHmac?: string;

  readonly network: BitcoinNetwork;

  constructor({
    policyHmac,
    ...walletConfig
  }: RegistrationConstructorArguments) {
    super();
    if (policyHmac) {
      const error = validateHex(policyHmac);
      if (error) throw new Error(`Invalid policyHmac`);
      this.policyHmac = policyHmac.toLowerCase();
    }

    this.network = walletConfig.network;

    this.walletPolicy = MultisigWalletPolicy.FromWalletConfig(walletConfig);
  }

  messages() {
    const messages = super.messages();

    messages.push({
      state: PENDING,
      level: INFO,
      code: "ledger.register",
      version: ">=2.1.0",
      text: "New Ledger functionality requires registering wallet details on device before signing a transaction.",
    });

    return messages;
  }

  get POLICY_HMAC() {
    return this.policyHmac || "";
  }

  set POLICY_HMAC(policyHmac: string) {
    this.policyHmac = policyHmac.toLowerCase();
  }

  /**
   * Returns the root fingerprint of the device as 8 hex characters.
   */
  async getXfp(): Promise<string> {
    return this.withBitcoinApp(
      (session) => session.getMasterFingerprint(),
      this.network
    );
  }

  /**
   * Registers the wallet policy on the device (the user confirms every
   * detail) unless an HMAC is already known and `verify` is false.
   * Returns the policy HMAC.
   */
  async registerWallet(verify = false): Promise<Buffer> {
    if (this.policyHmac && !verify) {
      return Buffer.from(this.policyHmac, "hex");
    }

    return this.withBitcoinApp(async (session) => {
      const policyHmac = await session.registerWallet(
        this.walletPolicy.toLedgerPolicy()
      );

      if (verify && this.policyHmac && this.policyHmac !== policyHmac) {
        console.error(
          `Policy registrations did not match. Expected ${this.policyHmac}; Actual: ${policyHmac}`
        );
      }

      this.policyHmac = policyHmac;
      return Buffer.from(policyHmac, "hex");
    }, this.network);
  }
}

interface LedgerRegisterWalletPolicyArguments
  extends RegistrationConstructorArguments {
  verify?: boolean;
}

export class LedgerRegisterWalletPolicy extends LedgerBitcoinV2WithRegistrationInteraction {
  readonly verify: boolean;

  constructor({
    verify = false,
    policyHmac,
    ...walletConfig
  }: LedgerRegisterWalletPolicyArguments) {
    super({ policyHmac, ...walletConfig });
    this.verify = verify;
  }

  messages() {
    const messages = super.messages();

    if (!this.POLICY_HMAC || this.verify) {
      messages.push({
        state: ACTIVE,
        level: INFO,
        code: "ledger.register",
        version: ">=2.1.0",
        text: "Confirm each detail about your wallet policy: name, policy, and signing key details",
        messages: [
          {
            text: "Your ledger will first ask you to confirm the wallet name",
            action: LEDGER_RIGHT_BUTTON,
          },
          {
            text: "Next you will have to approve the policy, e.g. sh(sortedmulti(2,@0/**,@1/**,@2/**))",
            action: LEDGER_RIGHT_BUTTON,
          },
          {
            text: "Then you can approve the data you've seen",
            action: LEDGER_BOTH_BUTTONS,
          },
          {
            text: "Finally, approve the key info for each key (root fingerprint, bip32 path, and xpub)",
            action: LEDGER_RIGHT_BUTTON,
          },
        ],
      });
    }
    return messages;
  }

  /**
   * Returns the policy HMAC as hex.
   */
  async run(): Promise<string> {
    const policyHmac = await this.registerWallet(this.verify);
    return policyHmac.toString("hex");
  }
}

interface ConfirmAddressConstructorArguments
  extends RegistrationConstructorArguments {
  // the expected address to compare against
  expected?: string;
  // whether or not to display the address to the user
  display?: boolean;
  bip32Path: string;
}

/**
 * Interaction for confirming an address on a ledger device. Registers the
 * wallet first if no policy HMAC is given.
 */
export class LedgerConfirmMultisigAddress extends LedgerBitcoinV2WithRegistrationInteraction {
  braidIndex: 0 | 1;

  addressIndex: number;

  bip32Path: string;

  readonly expected?: string;

  readonly display = true;

  constructor({
    policyHmac,
    display,
    expected,
    bip32Path,
    ...walletConfig
  }: ConfirmAddressConstructorArguments) {
    super({ policyHmac, ...walletConfig });

    this.bip32Path = bip32Path;

    // Get braid and address indexes from the bip32 path This should
    // always be the final 2 elements in the path.
    const [braidIndex, addressIndex] = bip32Path
      .split("/")
      .slice(-2)
      .map((index) => Number(index));

    if (braidIndex !== 1 && braidIndex !== 0) {
      throw new Error(`Invalid braid index ${braidIndex}`);
    }

    this.braidIndex = braidIndex;

    if (!Number.isInteger(addressIndex) || addressIndex < 0)
      throw new Error(`Invalid address index ${addressIndex}`);
    this.addressIndex = addressIndex;

    if (display) {
      this.display = display;
    }

    this.expected = expected;
  }

  messages() {
    const messages = super.messages();

    messages.push({
      state: PENDING,
      level: INFO,
      code: "ledger.confirm.address",
      version: ">2.1.0",
      text: `It can take a moment for the ledger to process the wallet and address data`,
    });

    if (this.display) {
      messages.push(
        {
          state: ACTIVE,
          level: INFO,
          code: "ledger.confirm.address",
          version: ">=2.1.0",
          text: `Confirm that the wallet name the address is from is correct`,
          action: LEDGER_RIGHT_BUTTON,
        },
        {
          state: ACTIVE,
          level: INFO,
          code: "ledger.confirm.address",
          version: ">=2.1.0",
          text: `Then your Ledger will show the address across several screens. Verify this matches the address you are confirming.`,
          action: LEDGER_RIGHT_BUTTON,
        }
      );
    }
    return messages;
  }

  getAddress(): Promise<string> {
    return this.withBitcoinApp(async (session) => {
      // make sure wallet is registered or has an hmac
      // before calling this method
      if (!this.POLICY_HMAC) {
        throw new Error(
          "Can't get wallet address without a wallet registration"
        );
      }
      return session.getWalletAddress(
        this.walletPolicy.toLedgerPolicy(),
        this.POLICY_HMAC,
        this.addressIndex,
        { change: this.braidIndex === 1, checkOnDevice: this.display }
      );
    }, this.network);
  }

  async run(): Promise<string> {
    return this.withSession(async () => {
      await this.registerWallet();
      return this.getAddress();
    });
  }
}

interface LedgerV2SignTxConstructorArguments
  extends RegistrationConstructorArguments {
  psbt: string | Buffer;

  progressCallback?: () => void;
  returnSignatureArray?: boolean;
}

/**
 * A partial signature returned by the Ledger for one input.
 */
export type LedgerSignatures = LedgerPartialSignature;

/**
 * Signs a multisig PSBT with a registered wallet policy. Registers the
 * wallet first (in the same device session) if no policy HMAC is given.
 *
 * Returns the PSBT with this device's partial signatures added, or an
 * array of hex signatures (ordered by input) when `returnSignatureArray`
 * is set.
 */
export class LedgerV2SignMultisigTransaction extends LedgerBitcoinV2WithRegistrationInteraction {
  private psbt: PsbtV2;

  private returnSignatureArray: boolean;

  private signatures: LedgerSignatures[] = [];

  // optionally, a callback that will be called once for every signature
  // produced by the device. The callback does not receive any argument.
  public progressCallback?: () => void;

  // keeping this until we have a way to add signatures to psbtv2 directly
  // this will store the the PSBT that was was passed in via args
  private unsignedPsbt: string;

  constructor({
    psbt,
    progressCallback,
    policyHmac,
    returnSignatureArray = false,
    ...walletConfig
  }: LedgerV2SignTxConstructorArguments) {
    super({ policyHmac, ...walletConfig });

    if (progressCallback) this.progressCallback = progressCallback;
    this.returnSignatureArray = returnSignatureArray;

    this.unsignedPsbt = Buffer.isBuffer(psbt) ? psbt.toString("base64") : psbt;

    const psbtVersion = getPsbtVersionNumber(psbt);
    switch (psbtVersion) {
      case 0:
        this.psbt = PsbtV2.FromV0(psbt, true);
        break;
      case 2:
        this.psbt = new PsbtV2(psbt);
        break;
      default:
        throw new Error(`PSBT of unsupported version ${psbtVersion}`);
    }
  }

  /**
   * Adds messages describing the signing flow.
   */
  messages() {
    const messages = super.messages();

    messages.push({
      state: ACTIVE,
      level: WARNING,
      code: "ledger.sign.delay",
      text: `Note: this process may take several minutes to complete`,
      preProcessingTime: this.preProcessingTime(),
      postProcessingTime: this.postProcessingTime(),
    });

    messages.push({
      state: ACTIVE,
      level: INFO,
      code: "ledger.sign",
      version: ">=2.1.0",
      text: `Review the transaction on your Ledger device and approve it.`,
      messages: [
        {
          text: `Your Ledger will show the name of the registered wallet you are spending from.`,
          action: LEDGER_RIGHT_BUTTON,
        },
        {
          text: `For each output, your Ledger will display the amount and the address.`,
          action: LEDGER_RIGHT_BUTTON,
        },
        {
          text: `Your Ledger will display the transaction fee.`,
          action: LEDGER_RIGHT_BUTTON,
        },
        {
          text: `Approve the transaction to sign it.`,
          action: LEDGER_BOTH_BUTTONS,
        },
      ],
    });

    return messages;
  }

  preProcessingTime() {
    // FIXME
    return 10;
  }

  postProcessingTime() {
    // FIXME
    return 10;
  }

  async signPsbt(): Promise<LedgerSignatures[]> {
    return this.withBitcoinApp(async (session) => {
      this.signatures = await session.signPsbt(
        this.walletPolicy.toLedgerPolicy(),
        this.POLICY_HMAC,
        this.psbt.serialize("base64")
      );
      if (this.progressCallback) {
        this.signatures.forEach(() => this.progressCallback?.());
      }
      return this.signatures;
    }, this.network);
  }

  get SIGNATURES() {
    return this.signatures.map((sig) =>
      Buffer.from(sig.signature).toString("hex")
    );
  }

  get SIGNED_PSTBT() {
    return addSignaturesToPSBT(
      this.network,
      this.unsignedPsbt,
      // array of pubkeys as buffers
      this.signatures.map((sig) => Buffer.from(sig.pubkey)),
      // array of sigs as buffers
      this.signatures.map((sig) => Buffer.from(sig.signature))
    );
  }

  async run() {
    return this.withSession(async () => {
      // register wallet if necessary, then sign in the same session
      await this.registerWallet();
      await this.signPsbt();
      if (this.returnSignatureArray) return this.SIGNATURES;
      return this.SIGNED_PSTBT;
    });
  }
}
