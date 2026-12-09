/**
 * Ledger Device Management Kit (DMK) integration.
 *
 * This is the only module that imports `@ledgerhq/*` packages. `ledger.ts`
 * loads it lazily with `import("./ledgerKit")`, so applications that never
 * talk to a Ledger don't load the DMK (or its global `reflect-metadata`
 * polyfill), and importing `@caravan/wallets` works in environments
 * without WebHID.
 */
import {
  type ConnectedDevice,
  type DeviceManagementKit,
  DeviceManagementKitBuilder,
  type DiscoveredDevice,
  GenuineCheckDeviceAction,
  GetAppAndVersionCommand,
  type GetAppAndVersionResponse,
  GetDeviceMetadataDeviceAction,
  type GetDeviceMetadataDAOutput,
  InstallOrUpdateAppsDeviceAction,
  type InstallOrUpdateAppsDAOutput,
  type InstallPlan,
  OpenAppDeviceAction,
  isSuccessCommandResult,
} from "@ledgerhq/device-management-kit";
import {
  RegisteredWallet,
  type SignerBtc,
  SignerBtcBuilder,
  WalletPolicy,
} from "@ledgerhq/device-signer-kit-bitcoin";
import {
  webHidIdentifier,
  webHidTransportFactory,
} from "@ledgerhq/device-transport-kit-web-hid";
import { firstValueFrom, skip, take, timeout } from "rxjs";

import {
  LEDGER_BITCOIN_APP,
  LEDGER_ERROR_TAGS,
  type DeviceActionIntermediateValueLike,
  type LedgerAppInfo,
  type LedgerAppVersion,
  type LedgerDeviceInfo,
  type LedgerDeviceModel,
  LedgerError,
  type LedgerInstallProgressListener,
  type LedgerInstallResult,
  type LedgerInteractionListener,
  type LedgerMessageSignature,
  type LedgerPartialSignature,
  type LedgerSession,
  type LedgerWalletPolicyData,
  assertBitcoinAppSupported,
  bytesToHex,
  expectedBitcoinAppName,
  isExpectedBitcoinApp,
  productNameForModel,
  runDeviceAction,
  toDmkPath,
  toLedgerError,
} from "./ledgerUtils";

/**
 * How long to wait for the list of already-authorized WebHID devices
 * before falling back to the browser's device picker.
 */
const AVAILABLE_DEVICES_TIMEOUT_MS = 1000;

let dmkInstance: DeviceManagementKit | null = null;

let busy = false;

/**
 * Release the one-session-at-a-time lock taken by `openLedgerSession`.
 */
function releaseSessionLock() {
  busy = false;
}

/**
 * One DMK per page, as Ledger recommends: the WebHID transport installs
 * global `navigator.hid` listeners and several instances would compete for
 * the same device.
 */
export function getDmk(): DeviceManagementKit {
  if (!dmkInstance) {
    dmkInstance = new DeviceManagementKitBuilder()
      .addTransport(webHidTransportFactory)
      .build();
  }
  return dmkInstance;
}

/** For tests: forget the DMK singleton and the busy flag. */
export function resetLedgerKit() {
  dmkInstance = null;
  releaseSessionLock();
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

function toWalletPolicy(policy: LedgerWalletPolicyData): WalletPolicy {
  return new WalletPolicy(policy.name, policy.descriptorTemplate, [
    ...policy.keys,
  ]);
}

function toRegisteredWallet(
  policy: LedgerWalletPolicyData,
  policyHmac: string
): RegisteredWallet {
  return new RegisteredWallet(
    policy.name,
    policy.descriptorTemplate,
    [...policy.keys],
    hexToBytes(policyHmac)
  );
}

type SelectedDevice =
  | { kind: "connected"; device: ConnectedDevice }
  | { kind: "discovered"; device: DiscoveredDevice };

/**
 * Pick the Ledger to talk to without prompting when possible:
 * 1. a device this DMK is already connected to,
 * 2. the only Ledger the user has already authorized for this site,
 * 3. otherwise the browser's WebHID picker (requires a user gesture).
 */
async function selectDevice(dmk: DeviceManagementKit): Promise<SelectedDevice> {
  const connected = dmk
    .listConnectedDevices()
    .filter((device) => device.transport === webHidIdentifier);
  if (connected.length > 0) {
    return { kind: "connected", device: connected[0] };
  }

  let available: DiscoveredDevice[] = [];
  try {
    available = await firstValueFrom(
      dmk.listenToAvailableDevices({ transport: webHidIdentifier }).pipe(
        // The transport first replays its cached device list (initially
        // empty), then emits again once navigator.hid.getDevices() resolves.
        skip(1),
        take(1),
        timeout({ first: AVAILABLE_DEVICES_TIMEOUT_MS })
      )
    );
  } catch (_e) {
    available = [];
  }
  if (available.length === 1) {
    return { kind: "discovered", device: available[0] };
  }

  try {
    const device = await firstValueFrom(
      dmk.startDiscovering({ transport: webHidIdentifier }),
      { defaultValue: null }
    );
    if (!device) throw toLedgerError({ _tag: "NoAccessibleDeviceError" });
    return { kind: "discovered", device };
  } catch (e) {
    throw toLedgerError(e);
  } finally {
    dmk.stopDiscovering().catch(() => null);
  }
}

class DmkLedgerSession implements LedgerSession {
  readonly deviceModel: LedgerDeviceModel;

  private closed = false;

  private signer: SignerBtc;

  constructor(
    private readonly dmk: DeviceManagementKit,
    private readonly sessionId: string,
    deviceModel: LedgerDeviceModel,
    private readonly onInteraction?: LedgerInteractionListener
  ) {
    this.deviceModel = deviceModel;
    this.signer = new SignerBtcBuilder({ dmk, sessionId }).build();
  }

  private run<Output>(
    start: () => any,
    onIntermediate?: (value: DeviceActionIntermediateValueLike) => void
  ): Promise<Output> {
    let action;
    try {
      action = start();
    } catch (e) {
      // e.g. the session disappeared because the device was unplugged
      return Promise.reject(toLedgerError(e));
    }
    return runDeviceAction<Output>(action, this.onInteraction, onIntermediate);
  }

  private executeDeviceAction(deviceAction: any) {
    return this.dmk.executeDeviceAction({
      sessionId: this.sessionId,
      deviceAction,
    });
  }

  async getAppAndVersion(): Promise<LedgerAppInfo> {
    let result;
    try {
      result = await this.dmk.sendCommand({
        sessionId: this.sessionId,
        command: new GetAppAndVersionCommand(),
      });
    } catch (e) {
      throw toLedgerError(e);
    }
    if (!isSuccessCommandResult(result)) throw toLedgerError(result.error);
    const data = result.data as GetAppAndVersionResponse;
    return { name: data.name, version: data.version };
  }

  /**
   * Make sure the right Bitcoin app is open: "Bitcoin" for mainnet,
   * "Bitcoin Test" for test networks, either one when `network` is not
   * known. Opens it (asking the user to unlock and confirm as needed) if
   * it isn't, then rejects apps that are too old.
   *
   * The DMK's signer would otherwise always open the mainnet "Bitcoin"
   * app, closing "Bitcoin Test".
   */
  async ensureBitcoinApp(network?: string | null): Promise<LedgerAppInfo> {
    let app: LedgerAppInfo | null = null;
    try {
      app = await this.getAppAndVersion();
    } catch (_e) {
      // most likely locked; OpenAppDeviceAction waits for the unlock
    }

    if (!app || !isExpectedBitcoinApp(app.name, network)) {
      const appName = expectedBitcoinAppName(network) || LEDGER_BITCOIN_APP;
      await this.run<void>(() =>
        this.dmk.executeDeviceAction({
          sessionId: this.sessionId,
          deviceAction: new OpenAppDeviceAction({ input: { appName } }),
        })
      );
      app = await this.getAppAndVersion();
      if (!isExpectedBitcoinApp(app.name, network)) {
        throw new LedgerError({
          tag: LEDGER_ERROR_TAGS.UNSUPPORTED_APP,
          message: `Open the ${appName} app on your Ledger and try again.`,
        });
      }
    }

    assertBitcoinAppSupported(app);
    return app;
  }

  async sendApdu(apdu: Uint8Array) {
    try {
      const response = await this.dmk.sendApdu({
        sessionId: this.sessionId,
        apdu,
      });
      return { statusCode: response.statusCode, data: response.data };
    } catch (e) {
      throw toLedgerError(e);
    }
  }

  async getExtendedPublicKey(
    bip32Path: string,
    { checkOnDevice = false }: { checkOnDevice?: boolean } = {}
  ): Promise<string> {
    const output = await this.run<{ extendedPublicKey: string }>(() =>
      this.signer.getExtendedPublicKey(toDmkPath(bip32Path), {
        checkOnDevice,
        skipOpenApp: true,
      })
    );
    return output.extendedPublicKey;
  }

  async getMasterFingerprint(): Promise<string> {
    const output = await this.run<{ masterFingerprint: Uint8Array }>(() =>
      this.signer.getMasterFingerprint({ skipOpenApp: true })
    );
    return bytesToHex(output.masterFingerprint);
  }

  async registerWallet(policy: LedgerWalletPolicyData): Promise<string> {
    const output = await this.run<{ hmac: Uint8Array }>(() =>
      this.signer.registerWallet(toWalletPolicy(policy), {
        skipOpenApp: true,
      })
    );
    return bytesToHex(output.hmac);
  }

  async getWalletAddress(
    policy: LedgerWalletPolicyData,
    policyHmac: string,
    addressIndex: number,
    { change, checkOnDevice }: { change: boolean; checkOnDevice: boolean }
  ): Promise<string> {
    const output = await this.run<{ address: string }>(() =>
      this.signer.getWalletAddress(
        toRegisteredWallet(policy, policyHmac),
        addressIndex,
        { change, checkOnDevice, skipOpenApp: true }
      )
    );
    return output.address;
  }

  async signPsbt(
    policy: LedgerWalletPolicyData,
    policyHmac: string,
    psbtBase64: string
  ): Promise<LedgerPartialSignature[]> {
    // Always pass a string: the signer checks `instanceof` against its own
    // bitcoinjs-lib v6 `Psbt`.
    const output = await this.run<Record<string, unknown>[]>(() =>
      this.signer.signPsbt(toRegisteredWallet(policy, policyHmac), psbtBase64, {
        skipOpenApp: true,
      })
    );
    return output
      .filter(
        (sig) =>
          sig.signature instanceof Uint8Array &&
          sig.pubkey instanceof Uint8Array
      )
      .map((sig) => ({
        inputIndex: sig.inputIndex as number,
        pubkey: sig.pubkey as Uint8Array,
        signature: sig.signature as Uint8Array,
      }))
      .sort((a, b) => a.inputIndex - b.inputIndex);
  }

  async signMessage(
    bip32Path: string,
    message: string
  ): Promise<LedgerMessageSignature> {
    const output = await this.run<LedgerMessageSignature>(() =>
      this.signer.signMessage(toDmkPath(bip32Path), message, {
        skipOpenApp: true,
      })
    );
    return { v: output.v, r: output.r, s: output.s };
  }

  // The setup actions below go to the dashboard themselves, closing any
  // open app, and talk to Ledger's servers over a secure channel.

  async getDeviceInfo(): Promise<LedgerDeviceInfo> {
    // Reuses the metadata the DMK cached earlier in this session (e.g. by
    // an install) when it is still valid, to avoid another device prompt.
    const output = await this.run<GetDeviceMetadataDAOutput>(() =>
      this.executeDeviceAction(
        new GetDeviceMetadataDeviceAction({
          input: { useSecureChannel: true },
        })
      )
    );
    const updates = new Map(
      (output.applicationsUpdates || []).map((app) => [
        app.versionName,
        app.version,
      ])
    );
    const apps: LedgerAppVersion[] = (output.applications || [])
      .filter((app) => app && app.versionName)
      .map((app) => ({
        name: app.versionName,
        version: app.version,
        update: updates.get(app.versionName) ?? null,
      }));
    return {
      model: this.deviceModel.productName,
      firmwareVersion: output.firmwareVersion.os,
      firmwareUpdate:
        output.firmwareUpdateContext?.availableUpdate?.finalFirmware.version ??
        null,
      apps,
    };
  }

  async genuineCheck(): Promise<boolean> {
    const output = await this.run<{ isGenuine: boolean }>(() =>
      this.executeDeviceAction(new GenuineCheckDeviceAction({ input: {} }))
    );
    return output.isGenuine;
  }

  async installOrUpdateApps(
    appNames: string[],
    onProgress?: LedgerInstallProgressListener
  ): Promise<LedgerInstallResult> {
    const output = await this.run<InstallOrUpdateAppsDAOutput>(
      () =>
        this.executeDeviceAction(
          new InstallOrUpdateAppsDeviceAction({
            input: {
              applications: appNames.map((name) => ({
                name,
                // install it if missing, update it if not the latest
                constraints: [{ minVersion: "latest" }],
              })),
              allowMissingApplication: false,
            },
          })
        ),
      (value) => {
        const plan = value.installPlan as InstallPlan | null | undefined;
        if (!onProgress || !plan) return;
        const app = plan.installPlan?.[plan.currentIndex];
        if (!app) return;
        onProgress({
          appName: app.versionName,
          appIndex: plan.currentIndex,
          appCount: plan.installPlan.length,
          progress: plan.currentProgress,
        });
      }
    );
    return {
      installed: output.successfullyInstalled.map((app) => ({
        name: app.versionName,
        version: app.version,
      })),
      alreadyInstalled: [...output.alreadyInstalled],
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.dmk.disconnect({ sessionId: this.sessionId });
    } catch (_e) {
      // already disconnected (e.g. unplugged); nothing to clean up
    } finally {
      releaseSessionLock();
    }
  }
}

/**
 * Connect to a Ledger over WebHID and return a session for it.
 *
 * Only one session can be open at a time; a second call while one is open
 * (e.g. a double-clicked button) rejects with a `LedgerBusy` error instead
 * of fighting over the device. Callers must `close()` the session.
 */
export async function openLedgerSession({
  onInteraction,
}: { onInteraction?: LedgerInteractionListener } = {}): Promise<LedgerSession> {
  if (busy) {
    throw new LedgerError({
      tag: LEDGER_ERROR_TAGS.BUSY,
      message:
        "Another Ledger request is already in progress. Finish or cancel it on your device first.",
    });
  }
  busy = true;

  try {
    const dmk = getDmk();
    if (!dmk.isEnvironmentSupported()) {
      throw new LedgerError({
        tag: LEDGER_ERROR_TAGS.UNSUPPORTED_BROWSER,
        message:
          "This browser can't connect to a Ledger. Use a desktop Chromium-based browser with WebHID support, such as Chrome, Edge or Brave.",
      });
    }

    const selected = await selectDevice(dmk);
    let sessionId: string;
    let deviceModel: LedgerDeviceModel;
    if (selected.kind === "connected") {
      sessionId = selected.device.sessionId;
      deviceModel = {
        id: selected.device.modelId,
        productName: productNameForModel(selected.device.modelId),
      };
    } else {
      try {
        sessionId = await dmk.connect({ device: selected.device });
      } catch (e) {
        throw toLedgerError(e);
      }
      // `deviceModel.id` is a per-connection uuid; `model` is the model id
      const { model, name } = selected.device.deviceModel;
      deviceModel = {
        id: model,
        productName: productNameForModel(model, name),
      };
    }

    return new DmkLedgerSession(dmk, sessionId, deviceModel, onInteraction);
  } catch (e) {
    releaseSessionLock();
    throw toLedgerError(e);
  }
}
