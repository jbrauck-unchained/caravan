/**
 * Pure helpers for the Ledger integration.
 *
 * Nothing in this module imports Ledger's Device Management Kit (DMK) at
 * runtime, so it is safe to load in any environment (Node, tests, SSR).
 * The DMK itself is only loaded lazily by `ledgerKit.ts` once a Ledger
 * interaction actually runs.
 */
import { Network } from "@caravan/bitcoin";

/** Name of the mainnet Bitcoin app on Ledger devices. */
export const LEDGER_BITCOIN_APP = "Bitcoin";

/** Name of the testnet Bitcoin app on Ledger devices. */
export const LEDGER_BITCOIN_TEST_APP = "Bitcoin Test";

/** Oldest Ledger Bitcoin app version this library supports. */
export const MIN_LEDGER_BITCOIN_APP_VERSION = "2.1.0";

/**
 * Error tags produced by this library itself (as opposed to tags
 * forwarded from the DMK).
 */
export const LEDGER_ERROR_TAGS = {
  BUSY: "LedgerBusy",
  STOPPED: "LedgerActionStopped",
  UNSUPPORTED_APP: "LedgerUnsupportedApp",
  UNSUPPORTED_BROWSER: "LedgerUnsupportedBrowser",
  NOT_GENUINE: "LedgerNotGenuine",
  UNKNOWN: "LedgerUnknownError",
} as const;

/**
 * A wallet policy as understood by the Ledger Bitcoin app (BIP-388).
 */
export interface LedgerWalletPolicyData {
  name: string;
  descriptorTemplate: string;
  keys: string[];
}

/**
 * A partial signature produced by the Ledger Bitcoin app for one input.
 * `signature` is DER-encoded with the sighash byte appended.
 */
export interface LedgerPartialSignature {
  inputIndex: number;
  pubkey: Uint8Array;
  signature: Uint8Array;
}

/** Raw `{v, r, s}` message signature as returned by the DMK. */
export interface LedgerMessageSignature {
  v: number;
  r: string;
  s: string;
}

export interface LedgerAppInfo {
  name: string;
  version: string;
}

export interface LedgerDeviceModel {
  id: string;
  productName: string;
}

/** An app installed on a Ledger, with the newer version if one exists. */
export interface LedgerAppVersion {
  name: string;
  version: string;
  /** The newer version Ledger offers, or `null` if this one is current. */
  update: string | null;
}

/** Firmware and app status of a Ledger, as reported by Ledger's servers. */
export interface LedgerDeviceInfo {
  /** e.g. "Ledger Nano S Plus" */
  model: string;
  firmwareVersion: string;
  /**
   * The newer firmware version Ledger offers, or `null` if the firmware is
   * current. Firmware can only be updated with Ledger Wallet.
   */
  firmwareUpdate: string | null;
  apps: LedgerAppVersion[];
}

/** Progress of an app install or update. */
export interface LedgerInstallProgress {
  appName: string;
  /** Zero-based position of `appName` among the apps being installed. */
  appIndex: number;
  appCount: number;
  /** From 0 to 1. */
  progress: number;
}

export type LedgerInstallProgressListener = (
  progress: LedgerInstallProgress
) => void;

export interface LedgerInstallResult {
  /** Apps that were installed or updated by this request. */
  installed: LedgerAppInfo[];
  /** Names of apps that were already installed and up to date. */
  alreadyInstalled: string[];
}

/**
 * Listener for device prompts reported while a Ledger action is pending,
 * e.g. `"unlock-device"`, `"confirm-open-app"`, `"verify-address"`,
 * `"register-wallet"`, `"sign-transaction"`, `"sign-personal-message"`.
 */
export type LedgerInteractionListener = (
  requiredUserInteraction: string,
  step?: string
) => void;

/**
 * One open connection to a Ledger device. Implemented by `ledgerKit.ts`
 * on top of the DMK; every Bitcoin call skips the DMK's own "open app"
 * step because `ensureBitcoinApp` has already taken care of it.
 */
export interface LedgerSession {
  readonly deviceModel: LedgerDeviceModel;
  ensureBitcoinApp(network?: string | null): Promise<LedgerAppInfo>;
  getAppAndVersion(): Promise<LedgerAppInfo>;
  sendApdu(apdu: Uint8Array): Promise<{
    statusCode: Uint8Array;
    data: Uint8Array;
  }>;
  getExtendedPublicKey(
    bip32Path: string,
    options?: { checkOnDevice?: boolean }
  ): Promise<string>;
  /** Root fingerprint as 8 hex characters. */
  getMasterFingerprint(): Promise<string>;
  /** Registers the policy on the device and returns its HMAC as hex. */
  registerWallet(policy: LedgerWalletPolicyData): Promise<string>;
  getWalletAddress(
    policy: LedgerWalletPolicyData,
    policyHmac: string,
    addressIndex: number,
    options: { change: boolean; checkOnDevice: boolean }
  ): Promise<string>;
  signPsbt(
    policy: LedgerWalletPolicyData,
    policyHmac: string,
    psbtBase64: string
  ): Promise<LedgerPartialSignature[]>;
  signMessage(
    bip32Path: string,
    message: string
  ): Promise<LedgerMessageSignature>;
  /**
   * Firmware version, installed apps and available updates. Closes any
   * open app and uses Ledger's servers; the user may be asked on the device
   * to allow a secure connection.
   */
  getDeviceInfo(): Promise<LedgerDeviceInfo>;
  /**
   * Ask Ledger's servers whether the device is genuine. Closes any open
   * app; the user is asked on the device to allow a secure connection.
   */
  genuineCheck(): Promise<boolean>;
  /**
   * Install the named apps, or update them to the latest version, through
   * Ledger's servers. Closes any open app.
   */
  installOrUpdateApps(
    appNames: string[],
    onProgress?: LedgerInstallProgressListener
  ): Promise<LedgerInstallResult>;
  close(): Promise<void>;
}

const HEX_STATUS_WORD = /^[0-9a-f]{4}$/i;

/**
 * Error thrown by every Ledger interaction.
 *
 * `tag` is the DMK error tag (e.g. `DeviceLockedError`) or one of
 * `LEDGER_ERROR_TAGS`. `statusCode` is the numeric APDU status word when
 * the device returned one (e.g. `0x6985` when the user rejected).
 */
export class LedgerError extends Error {
  readonly tag: string;

  readonly errorCode?: string | null;

  readonly statusCode?: number;

  readonly cause?: unknown;

  constructor({
    message,
    tag,
    errorCode,
    cause,
  }: {
    message: string;
    tag: string;
    errorCode?: string | null;
    cause?: unknown;
  }) {
    super(message);
    Reflect.setPrototypeOf(this, LedgerError.prototype);
    this.name = "LedgerError";
    this.tag = tag;
    this.errorCode = errorCode;
    this.cause = cause;
    if (errorCode && HEX_STATUS_WORD.test(errorCode)) {
      this.statusCode = parseInt(errorCode, 16);
    }
  }
}

const LOCKED_MESSAGE = "Your Ledger is locked. Unlock it and try again.";
const DISCONNECTED_MESSAGE =
  "Your Ledger was disconnected. Reconnect it, unlock it and try again.";
const UNSUPPORTED_BROWSER_MESSAGE =
  "This browser can't connect to a Ledger. Use a desktop Chromium-based browser with WebHID support, such as Chrome, Edge or Brave.";
const LEDGER_SERVERS_UNREACHABLE_MESSAGE =
  "Couldn't reach Ledger's servers. Check your internet connection and try again.";

const MESSAGES_BY_ERROR_CODE: Record<string, string> = {
  "6985": "The request was rejected on your Ledger.",
  "5501": "The request was declined on your Ledger.",
  "5515": LOCKED_MESSAGE,
  "6807":
    "The required Bitcoin app is not installed on your Ledger. Install it with Ledger Wallet and try again.",
  "6e00":
    "The Bitcoin app is not open on your Ledger. Open the Bitcoin app and try again.",
  "6d00":
    "The app open on your Ledger doesn't support this request. Open the Bitcoin app (version 2.1.0 or later) and try again.",
  b007: "Your Ledger couldn't verify this wallet's registration. Register the wallet on this device again and retry.",
  b008: "Your Ledger couldn't verify this wallet's registration. Register the wallet on this device again and retry.",
  "6a80": "Your Ledger rejected the request because its data is invalid.",
};

const MESSAGES_BY_TAG: Record<string, string> = {
  DeviceLockedError: LOCKED_MESSAGE,
  RefusedByUserDAError: "The request was rejected on your Ledger.",
  NoAccessibleDeviceError:
    "No Ledger was selected. Plug in and unlock your Ledger, then select it in your browser's device dialog.",
  WebHidTransportNotSupportedError: UNSUPPORTED_BROWSER_MESSAGE,
  TransportNotSupportedError: UNSUPPORTED_BROWSER_MESSAGE,
  NoTransportProvidedError: UNSUPPORTED_BROWSER_MESSAGE,
  NoTransportsProvidedError: UNSUPPORTED_BROWSER_MESSAGE,
  DeviceNotRecognizedError:
    "This Ledger model wasn't recognized. Update your Ledger's firmware and try again.",
  UnknownDeviceError:
    "This Ledger model wasn't recognized. Update your Ledger's firmware and try again.",
  DeviceNotOnboardedError:
    "This Ledger hasn't been set up yet. Finish setting it up on the device (choose a PIN and write down the recovery phrase), then try again.",
  OutOfMemoryDAError:
    "There isn't enough space on your Ledger. Remove an app you don't use with Ledger Wallet, then try again.",
  UnsupportedFirmwareDAError:
    "Your Ledger's firmware is too old. Update it with Ledger Wallet, then try again.",
  UnsupportedApplicationDAError:
    "This app isn't available for your Ledger's firmware. Update the firmware with Ledger Wallet, then try again.",
  WebSocketConnectionError: LEDGER_SERVERS_UNREACHABLE_MESSAGE,
  FetchError: LEDGER_SERVERS_UNREACHABLE_MESSAGE,
  NetworkDAError: LEDGER_SERVERS_UNREACHABLE_MESSAGE,
  DeviceDisconnectedWhileSendingError: DISCONNECTED_MESSAGE,
  DeviceDisconnectedBeforeSendingApdu: DISCONNECTED_MESSAGE,
  DeviceSessionNotFound: DISCONNECTED_MESSAGE,
  DisconnectError: DISCONNECTED_MESSAGE,
  ReconnectionFailedError: DISCONNECTED_MESSAGE,
  SendApduTimeoutError:
    "Timed out waiting for your Ledger. Make sure it is unlocked and try again.",
  SendCommandTimeoutError:
    "Timed out waiting for your Ledger. Make sure it is unlocked and try again.",
  DeviceBusyError:
    "Your Ledger is busy with another request. Wait for it to finish and try again.",
  AlreadySendingApduError:
    "Your Ledger is busy with another request. Wait for it to finish and try again.",
  SendApduConcurrencyError:
    "Your Ledger is busy with another request. Wait for it to finish and try again.",
};

/**
 * DMK `SecureChannelError`s (talking to Ledger's servers) carry the actual
 * problem in `errorType`. Types the DMK already turns into their own
 * errors (locked, refused, out of memory) aren't listed.
 */
const MESSAGES_BY_SECURE_CHANNEL_ERROR_TYPE: Record<string, string> = {
  InvalidConnection: LEDGER_SERVERS_UNREACHABLE_MESSAGE,
  WebSocketError: LEDGER_SERVERS_UNREACHABLE_MESSAGE,
  WebSocketClosed: LEDGER_SERVERS_UNREACHABLE_MESSAGE,
  ServerError:
    "Ledger's servers reported an error. Wait a few minutes and try again.",
  Transport: DISCONNECTED_MESSAGE,
};

function readString(obj: unknown, key: string): string | null {
  if (obj && typeof obj === "object" && key in obj) {
    const value = (obj as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length) return value;
  }
  return null;
}

/**
 * Convert anything thrown or emitted by the DMK (plain objects tagged with
 * `_tag`, not `Error` subclasses) into a `LedgerError` with a message that
 * can be shown to users.
 */
export function toLedgerError(err: unknown): LedgerError {
  if (err instanceof LedgerError) return err;

  const tag = readString(err, "_tag") || LEDGER_ERROR_TAGS.UNKNOWN;
  const rawErrorCode = (err as { errorCode?: unknown } | null)?.errorCode;
  const errorCode =
    typeof rawErrorCode === "string" ? rawErrorCode.toLowerCase() : "";

  const secureChannelErrorType =
    tag === "SecureChannelError" ? readString(err, "errorType") : null;

  const mapped =
    (errorCode && MESSAGES_BY_ERROR_CODE[errorCode]) ||
    (secureChannelErrorType &&
      MESSAGES_BY_SECURE_CHANNEL_ERROR_TYPE[secureChannelErrorType]) ||
    MESSAGES_BY_TAG[tag];

  const original =
    readString(err, "message") ||
    readString((err as { originalError?: unknown })?.originalError, "message");

  let message = mapped;
  if (!message) {
    const fallback = original || (typeof err === "string" && err) || tag;
    message = `Ledger error: ${fallback}`;
  }

  return new LedgerError({
    message,
    tag,
    errorCode: errorCode || null,
    cause: err,
  });
}

/**
 * Convert a Caravan BIP32 path (`m/48'/0'/0'/2'`, `m/48h/0h/0h/2h`) to the
 * format the DMK expects (`48'/0'/0'/2'`). The DMK rejects a leading `m/`
 * and silently treats `h` as unhardened.
 */
export function toDmkPath(bip32Path: string): string {
  const segments = bip32Path.trim().split("/");
  if (segments[0] === "m" || segments[0] === "M") segments.shift();
  return segments
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.replace(/[hH]$/, "'"))
    .join("/");
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/**
 * Which Bitcoin app should be open for `network`. `undefined` means either
 * Bitcoin app is acceptable.
 */
export function expectedBitcoinAppName(network?: string | null): string | null {
  if (!network) return null;
  return network === Network.MAINNET
    ? LEDGER_BITCOIN_APP
    : LEDGER_BITCOIN_TEST_APP;
}

/**
 * The Bitcoin app to install for `network`: "Bitcoin" for mainnet or an
 * unknown network, "Bitcoin Test" for testnet, regtest and signet.
 */
export function bitcoinAppsForNetwork(network?: string | null): string[] {
  return [expectedBitcoinAppName(network) || LEDGER_BITCOIN_APP];
}

export function isExpectedBitcoinApp(appName: string, network?: string | null) {
  const expected = expectedBitcoinAppName(network);
  if (expected) return appName === expected;
  return appName === LEDGER_BITCOIN_APP || appName === LEDGER_BITCOIN_TEST_APP;
}

function parseVersion(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version
    .split("-")[0]
    .split(".")
    .map((part) => parseInt(part, 10) || 0);
  return [major, minor, patch];
}

/** Returns a negative number, zero or a positive number like `sort`. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * Throws if the open app is the legacy Bitcoin app or older than 2.1.0.
 * Those apps don't speak the wallet-policy protocol the DMK uses.
 */
export function assertBitcoinAppSupported(app: LedgerAppInfo): void {
  if (app.name.toLowerCase().includes("legacy")) {
    throw new LedgerError({
      tag: LEDGER_ERROR_TAGS.UNSUPPORTED_APP,
      message: `The "${app.name}" app is not supported. Open the ${LEDGER_BITCOIN_APP} app (version ${MIN_LEDGER_BITCOIN_APP_VERSION} or later) instead.`,
    });
  }
  if (compareVersions(app.version, MIN_LEDGER_BITCOIN_APP_VERSION) < 0) {
    throw new LedgerError({
      tag: LEDGER_ERROR_TAGS.UNSUPPORTED_APP,
      message: `Your Ledger ${app.name} app is version ${app.version}. Version ${MIN_LEDGER_BITCOIN_APP_VERSION} or later is required. Update it with Ledger Wallet and try again.`,
    });
  }
}

const PRODUCT_NAMES: Record<string, string> = {
  nanoS: "Ledger Nano S",
  nanoSP: "Ledger Nano S Plus",
  nanoX: "Ledger Nano X",
  stax: "Ledger Stax",
  flex: "Ledger Flex",
  apexp: "Ledger Nano Gen5",
};

export function productNameForModel(modelId: string, fallback?: string) {
  return PRODUCT_NAMES[modelId] || fallback || `Ledger (${modelId})`;
}

function stripHexPrefix(hex: string): string {
  return hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
}

/**
 * Normalize a Ledger `{v, r, s}` message signature into a canonical
 * BIP-137 base64 65-byte signature.
 *
 * The Bitcoin app returns `v` as a full header byte (`27 + 4 + recid`),
 * while older SDKs returned the bare recovery id. Both are reduced to the
 * recovery id, then re-encoded in the segwit-bech32 (P2WPKH) range
 * (`39 + recid`), which matches the address type Caravan's verifier
 * derives from the cosigner pubkey.
 *
 * `r` and `s` may carry a `0x` prefix or have leading zeros stripped, so
 * they are normalized to 32 bytes each.
 */
export function normalizeLedgerSignature(vrs: LedgerMessageSignature): string {
  const recoveryId = vrs.v >= 27 ? (vrs.v - 27) % 4 : vrs.v;
  if (recoveryId < 0 || recoveryId > 3) {
    throw new Error(`Invalid signature recovery value from Ledger: ${vrs.v}`);
  }
  const headerByte = recoveryId + 39;
  const sig = Buffer.concat([
    Buffer.from([headerByte]),
    Buffer.from(stripHexPrefix(vrs.r).padStart(64, "0"), "hex"),
    Buffer.from(stripHexPrefix(vrs.s).padStart(64, "0"), "hex"),
  ]);
  return sig.toString("base64");
}

/** The subset of a DMK device action this library relies on. */
export interface DeviceActionLike<Output> {
  observable: {
    subscribe(observer: {
      next: (state: DeviceActionStateLike<Output>) => void;
      error: (err: unknown) => void;
      complete: () => void;
    }): { unsubscribe(): void };
  };
  cancel(): void;
}

export interface DeviceActionIntermediateValueLike {
  requiredUserInteraction?: string;
  step?: string;
  [key: string]: unknown;
}

export interface DeviceActionStateLike<Output> {
  status: string;
  output?: Output;
  error?: unknown;
  intermediateValue?: DeviceActionIntermediateValueLike;
}

/**
 * Await a DMK device action.
 *
 * Resolves with `output` once the action completes. Rejects with a
 * `LedgerError` if it errors, is stopped, or ends without completing.
 * Every pending state that needs the user to do something on the device
 * is reported to `onInteraction`. Every pending state's intermediate value
 * (e.g. install progress) is passed to `onIntermediate`.
 */
export function runDeviceAction<Output>(
  action: DeviceActionLike<Output>,
  onInteraction?: LedgerInteractionListener,
  onIntermediate?: (intermediateValue: DeviceActionIntermediateValueLike) => void
): Promise<Output> {
  return new Promise<Output>((resolve, reject) => {
    let settled = false;
    let lastInteraction: string | undefined;
    let subscription: { unsubscribe(): void } | undefined;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
      // Deferred so it also works when the observable emits synchronously
      // inside subscribe(), before `subscription` is assigned.
      Promise.resolve().then(() => subscription?.unsubscribe());
    };

    subscription = action.observable.subscribe({
      next: (state) => {
        switch (state.status) {
          case "pending": {
            const interaction =
              state.intermediateValue?.requiredUserInteraction;
            if (
              onInteraction &&
              interaction &&
              interaction !== "none" &&
              interaction !== lastInteraction
            ) {
              onInteraction(interaction, state.intermediateValue?.step);
            }
            lastInteraction = interaction;
            if (onIntermediate && state.intermediateValue) {
              onIntermediate(state.intermediateValue);
            }
            break;
          }
          case "completed":
            finish(() => resolve(state.output as Output));
            break;
          case "error":
            finish(() => reject(toLedgerError(state.error)));
            break;
          case "stopped":
            finish(() =>
              reject(
                new LedgerError({
                  tag: LEDGER_ERROR_TAGS.STOPPED,
                  message: "The Ledger request was cancelled.",
                })
              )
            );
            break;
          default:
            break;
        }
      },
      error: (err) => finish(() => reject(toLedgerError(err))),
      complete: () =>
        finish(() =>
          reject(
            new LedgerError({
              tag: LEDGER_ERROR_TAGS.STOPPED,
              message: "The Ledger request ended before it completed.",
            })
          )
        ),
    });
  });
}
