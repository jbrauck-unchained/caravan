import { Network } from "@caravan/bitcoin";
import { BehaviorSubject, EMPTY, of, throwError } from "rxjs";

import { openLedgerSession, resetLedgerKit } from "./ledgerKit";
import { LEDGER_ERROR_TAGS, LedgerError } from "./ledgerUtils";

const { mockDmk, mockSigner, builderArgs } = vi.hoisted(() => ({
  mockDmk: {} as Record<string, any>,
  mockSigner: {} as Record<string, any>,
  builderArgs: [] as any[],
}));

vi.mock("@ledgerhq/device-management-kit", () => {
  class DeviceManagementKitBuilder {
    addTransport() {
      return this;
    }

    build() {
      return mockDmk;
    }
  }
  class GetAppAndVersionCommand {
    readonly name = "getAppAndVersion";
  }
  class FakeDeviceAction {
    readonly args: unknown;

    constructor(args: unknown) {
      this.args = args;
    }
  }
  class OpenAppDeviceAction extends FakeDeviceAction {}
  class GenuineCheckDeviceAction extends FakeDeviceAction {}
  class InstallOrUpdateAppsDeviceAction extends FakeDeviceAction {}
  class GetDeviceMetadataDeviceAction extends FakeDeviceAction {}
  return {
    DeviceManagementKitBuilder,
    GetAppAndVersionCommand,
    OpenAppDeviceAction,
    GenuineCheckDeviceAction,
    InstallOrUpdateAppsDeviceAction,
    GetDeviceMetadataDeviceAction,
    isSuccessCommandResult: (result: { status: string }) =>
      result.status === "SUCCESS",
  };
});

vi.mock("@ledgerhq/device-signer-kit-bitcoin", () => {
  class SignerBtcBuilder {
    constructor(args: unknown) {
      builderArgs.push(args);
    }

    build() {
      return mockSigner;
    }
  }
  class WalletPolicy {
    readonly name: string;

    readonly descriptorTemplate: string;

    readonly keys: string[];

    constructor(name: string, descriptorTemplate: string, keys: string[]) {
      this.name = name;
      this.descriptorTemplate = descriptorTemplate;
      this.keys = keys;
    }
  }
  class RegisteredWallet extends WalletPolicy {
    readonly hmac: Uint8Array;

    constructor(
      name: string,
      descriptorTemplate: string,
      keys: string[],
      hmac: Uint8Array
    ) {
      super(name, descriptorTemplate, keys);
      this.hmac = hmac;
    }
  }
  return { SignerBtcBuilder, WalletPolicy, RegisteredWallet };
});

vi.mock("@ledgerhq/device-transport-kit-web-hid", () => ({
  webHidIdentifier: "WEB-HID",
  webHidTransportFactory: () => ({}),
}));

const DEVICE = {
  id: "random-uuid",
  name: "Nano S+",
  transport: "WEB-HID",
  deviceModel: { id: "random-uuid", model: "nanoSP", name: "Nano S+" },
};

function completed<T>(output: T) {
  return {
    observable: of(
      {
        status: "pending",
        intermediateValue: { requiredUserInteraction: "none" },
      },
      { status: "completed", output }
    ),
    cancel: vi.fn(),
  };
}

function appResult(name: string, version = "2.4.1") {
  return { status: "SUCCESS", data: { name, version } };
}

const POLICY = {
  name: "My Wallet",
  descriptorTemplate: "wsh(sortedmulti(2,@0/**,@1/**))",
  keys: ["[aaaaaaaa/48'/1'/0'/2']tpubA", "[bbbbbbbb/48'/1'/0'/2']tpubB"],
};
const HMAC = "ab".repeat(32);

describe("ledgerKit", () => {
  beforeEach(() => {
    resetLedgerKit();
    builderArgs.length = 0;
    Object.assign(mockDmk, {
      isEnvironmentSupported: vi.fn(() => true),
      listConnectedDevices: vi.fn(() => []),
      listenToAvailableDevices: vi.fn(() => of([], [DEVICE])),
      startDiscovering: vi.fn(() => of(DEVICE)),
      stopDiscovering: vi.fn(async () => null),
      connect: vi.fn(async () => "session-1"),
      disconnect: vi.fn(async () => null),
      sendCommand: vi.fn(async () => appResult("Bitcoin")),
      executeDeviceAction: vi.fn(() => completed(null)),
      sendApdu: vi.fn(async () => ({
        statusCode: Uint8Array.from([0x90, 0x00]),
        data: Uint8Array.from([1, 2]),
      })),
    });
    Object.assign(mockSigner, {
      getExtendedPublicKey: vi.fn(() =>
        completed({ extendedPublicKey: "tpubXYZ" })
      ),
      getMasterFingerprint: vi.fn(() =>
        completed({
          masterFingerprint: Uint8Array.from([0xf5, 0x7e, 0xc6, 0x5d]),
        })
      ),
      registerWallet: vi.fn(() =>
        completed({ hmac: Uint8Array.from(Buffer.from(HMAC, "hex")) })
      ),
      getWalletAddress: vi.fn(() => completed({ address: "tb1qaddress" })),
      signPsbt: vi.fn(() => completed([])),
      signMessage: vi.fn(() => completed({ v: 31, r: "0x01", s: "0x02" })),
    });
  });

  describe("openLedgerSession", () => {
    it("connects to the single already-authorized device without the picker", async () => {
      const session = await openLedgerSession();
      expect(mockDmk.listenToAvailableDevices).toHaveBeenCalledWith({
        transport: "WEB-HID",
      });
      expect(mockDmk.startDiscovering).not.toHaveBeenCalled();
      expect(mockDmk.connect).toHaveBeenCalledWith({ device: DEVICE });
      expect(session.deviceModel).toEqual({
        id: "nanoSP",
        productName: "Ledger Nano S Plus",
      });
      expect(builderArgs).toEqual([{ dmk: mockDmk, sessionId: "session-1" }]);
      await session.close();
    });

    it("waits for the refreshed device list instead of the cached empty one", async () => {
      // the transport's BehaviorSubject replays [] before getDevices() resolves
      const devices = new BehaviorSubject<any[]>([]);
      mockDmk.listenToAvailableDevices.mockReturnValue(devices);
      const opening = openLedgerSession();
      await Promise.resolve();
      devices.next([DEVICE]);
      const session = await opening;
      expect(mockDmk.startDiscovering).not.toHaveBeenCalled();
      expect(mockDmk.connect).toHaveBeenCalledWith({ device: DEVICE });
      await session.close();
    });

    it("falls back to the picker if the device list never refreshes", async () => {
      vi.useFakeTimers();
      try {
        mockDmk.listenToAvailableDevices.mockReturnValue(
          new BehaviorSubject<any[]>([])
        );
        const opening = openLedgerSession();
        await vi.advanceTimersByTimeAsync(1000);
        const session = await opening;
        expect(mockDmk.startDiscovering).toHaveBeenCalled();
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("treats a picker that returns no device as no selection", async () => {
      mockDmk.listenToAvailableDevices.mockReturnValue(of([], []));
      mockDmk.startDiscovering.mockReturnValue(EMPTY);
      await expect(openLedgerSession()).rejects.toMatchObject({
        tag: "NoAccessibleDeviceError",
      });
    });

    it("shows the browser picker when no device is authorized yet", async () => {
      mockDmk.listenToAvailableDevices.mockReturnValue(of([], []));
      const session = await openLedgerSession();
      expect(mockDmk.startDiscovering).toHaveBeenCalledWith({
        transport: "WEB-HID",
      });
      expect(mockDmk.stopDiscovering).toHaveBeenCalled();
      expect(mockDmk.connect).toHaveBeenCalledWith({ device: DEVICE });
      await session.close();
    });

    it("shows the browser picker when several devices are authorized", async () => {
      mockDmk.listenToAvailableDevices.mockReturnValue(
        of([], [DEVICE, DEVICE])
      );
      const session = await openLedgerSession();
      expect(mockDmk.startDiscovering).toHaveBeenCalled();
      await session.close();
    });

    it("reuses a device the DMK is already connected to", async () => {
      mockDmk.listConnectedDevices.mockReturnValue([
        { transport: "WEB-HID", sessionId: "existing", modelId: "flex" },
      ]);
      const session = await openLedgerSession();
      expect(mockDmk.connect).not.toHaveBeenCalled();
      expect(session.deviceModel.productName).toEqual("Ledger Flex");
      await session.close();
      expect(mockDmk.disconnect).toHaveBeenCalledWith({
        sessionId: "existing",
      });
    });

    it("maps a dismissed picker to a LedgerError and releases the lock", async () => {
      mockDmk.listenToAvailableDevices.mockReturnValue(of([], []));
      mockDmk.startDiscovering.mockReturnValue(
        throwError(() => ({ _tag: "NoAccessibleDeviceError" }))
      );
      await expect(openLedgerSession()).rejects.toMatchObject({
        tag: "NoAccessibleDeviceError",
        message: expect.stringMatching(/select it in your browser/),
      });

      mockDmk.startDiscovering.mockReturnValue(of(DEVICE));
      const session = await openLedgerSession();
      await session.close();
    });

    it("rejects in browsers without WebHID", async () => {
      mockDmk.isEnvironmentSupported.mockReturnValue(false);
      await expect(openLedgerSession()).rejects.toMatchObject({
        tag: LEDGER_ERROR_TAGS.UNSUPPORTED_BROWSER,
      });
      mockDmk.isEnvironmentSupported.mockReturnValue(true);
      const session = await openLedgerSession();
      await session.close();
    });

    it("maps connection failures to LedgerErrors", async () => {
      mockDmk.connect.mockRejectedValue({ _tag: "DeviceNotRecognizedError" });
      await expect(openLedgerSession()).rejects.toMatchObject({
        tag: "DeviceNotRecognizedError",
      });
    });

    it("allows only one session at a time", async () => {
      const session = await openLedgerSession();
      await expect(openLedgerSession()).rejects.toMatchObject({
        tag: LEDGER_ERROR_TAGS.BUSY,
      });
      expect(mockDmk.connect).toHaveBeenCalledTimes(1);

      await session.close();
      expect(mockDmk.disconnect).toHaveBeenCalledWith({
        sessionId: "session-1",
      });

      const next = await openLedgerSession();
      await next.close();
    });

    it("closes only once and tolerates disconnect failures", async () => {
      mockDmk.disconnect.mockRejectedValue(new Error("already gone"));
      const session = await openLedgerSession();
      await session.close();
      await session.close();
      expect(mockDmk.disconnect).toHaveBeenCalledTimes(1);
      const next = await openLedgerSession();
      await next.close();
    });
  });

  describe("ensureBitcoinApp", () => {
    it("does nothing when the expected app is already open", async () => {
      const session = await openLedgerSession();
      await expect(session.ensureBitcoinApp(Network.MAINNET)).resolves.toEqual({
        name: "Bitcoin",
        version: "2.4.1",
      });
      expect(mockDmk.executeDeviceAction).not.toHaveBeenCalled();
      await session.close();
    });

    it("accepts either Bitcoin app when the network is unknown", async () => {
      mockDmk.sendCommand.mockResolvedValue(appResult("Bitcoin Test"));
      const session = await openLedgerSession();
      await session.ensureBitcoinApp();
      expect(mockDmk.executeDeviceAction).not.toHaveBeenCalled();
      await session.close();
    });

    it("opens Bitcoin Test for testnet", async () => {
      mockDmk.sendCommand
        .mockResolvedValueOnce(appResult("Bitcoin"))
        .mockResolvedValueOnce(appResult("Bitcoin Test"));
      const onInteraction = vi.fn();
      mockDmk.executeDeviceAction.mockReturnValue({
        observable: of(
          {
            status: "pending",
            intermediateValue: {
              requiredUserInteraction: "confirm-open-app",
              step: "os.openApp.steps.confirmOpenApp",
            },
          },
          { status: "completed", output: null }
        ),
        cancel: vi.fn(),
      });
      const session = await openLedgerSession({ onInteraction });
      await expect(session.ensureBitcoinApp(Network.TESTNET)).resolves.toEqual({
        name: "Bitcoin Test",
        version: "2.4.1",
      });
      const { sessionId, deviceAction } =
        mockDmk.executeDeviceAction.mock.calls[0][0];
      expect(sessionId).toEqual("session-1");
      expect(deviceAction.args).toEqual({ input: { appName: "Bitcoin Test" } });
      expect(onInteraction).toHaveBeenCalledWith(
        "confirm-open-app",
        "os.openApp.steps.confirmOpenApp"
      );
      await session.close();
    });

    it("opens the Bitcoin app from a locked device", async () => {
      mockDmk.sendCommand
        .mockResolvedValueOnce({
          status: "ERROR",
          error: { _tag: "DeviceLockedError", errorCode: "5515" },
        })
        .mockResolvedValueOnce(appResult("Bitcoin"));
      const session = await openLedgerSession();
      await session.ensureBitcoinApp();
      expect(
        mockDmk.executeDeviceAction.mock.calls[0][0].deviceAction.args
      ).toEqual({ input: { appName: "Bitcoin" } });
      await session.close();
    });

    it("rejects when the open fails", async () => {
      mockDmk.sendCommand.mockResolvedValue(appResult("BOLOS", "1.1.0"));
      mockDmk.executeDeviceAction.mockReturnValue({
        observable: of({
          status: "error",
          error: { _tag: "OpenAppCommandError", errorCode: "6807" },
        }),
        cancel: vi.fn(),
      });
      const session = await openLedgerSession();
      await expect(session.ensureBitcoinApp(Network.MAINNET)).rejects.toThrow(
        /not installed/
      );
      await session.close();
    });

    it("rejects when a different app is still open afterwards", async () => {
      mockDmk.sendCommand.mockResolvedValue(appResult("Ethereum"));
      const session = await openLedgerSession();
      await expect(session.ensureBitcoinApp(Network.MAINNET)).rejects.toThrow(
        /Open the Bitcoin app/
      );
      await session.close();
    });

    it("rejects Bitcoin apps older than 2.1.0", async () => {
      mockDmk.sendCommand.mockResolvedValue(appResult("Bitcoin", "2.0.6"));
      const session = await openLedgerSession();
      await expect(session.ensureBitcoinApp()).rejects.toMatchObject({
        tag: LEDGER_ERROR_TAGS.UNSUPPORTED_APP,
      });
      await session.close();
    });
  });

  describe("Bitcoin signer calls", () => {
    let session: Awaited<ReturnType<typeof openLedgerSession>>;

    beforeEach(async () => {
      session = await openLedgerSession();
    });

    afterEach(async () => {
      await session.close();
    });

    it("exports an xpub with a DMK-format path, skipping the app check", async () => {
      await expect(
        session.getExtendedPublicKey("m/48h/1h/0h/2h", { checkOnDevice: true })
      ).resolves.toEqual("tpubXYZ");
      expect(mockSigner.getExtendedPublicKey).toHaveBeenCalledWith(
        "48'/1'/0'/2'",
        { checkOnDevice: true, skipOpenApp: true }
      );
    });

    it("returns the master fingerprint as hex", async () => {
      await expect(session.getMasterFingerprint()).resolves.toEqual("f57ec65d");
      expect(mockSigner.getMasterFingerprint).toHaveBeenCalledWith({
        skipOpenApp: true,
      });
    });

    it("registers a wallet policy and returns the HMAC as hex", async () => {
      await expect(session.registerWallet(POLICY)).resolves.toEqual(HMAC);
      const [policy, options] = mockSigner.registerWallet.mock.calls[0];
      expect(policy).toMatchObject(POLICY);
      expect(policy.keys).not.toBe(POLICY.keys);
      expect(options).toEqual({ skipOpenApp: true });
    });

    it("gets a registered wallet's address", async () => {
      await expect(
        session.getWalletAddress(POLICY, HMAC, 7, {
          change: true,
          checkOnDevice: true,
        })
      ).resolves.toEqual("tb1qaddress");
      const [wallet, index, options] =
        mockSigner.getWalletAddress.mock.calls[0];
      expect(wallet).toMatchObject(POLICY);
      expect(Buffer.from(wallet.hmac).toString("hex")).toEqual(HMAC);
      expect(index).toEqual(7);
      expect(options).toEqual({
        change: true,
        checkOnDevice: true,
        skipOpenApp: true,
      });
    });

    it("signs a PSBT string and returns partial signatures by input", async () => {
      const sig = (inputIndex: number) => ({
        inputIndex,
        pubkey: Uint8Array.from([inputIndex]),
        signature: Uint8Array.from([0x30, inputIndex]),
      });
      mockSigner.signPsbt.mockReturnValue(
        completed([
          sig(2),
          {
            inputIndex: 1,
            participantPubkey: Uint8Array.from([1]),
            aggregatedPubkey: Uint8Array.from([1]),
            tapleafHash: Uint8Array.from([]),
            partialSignature: Uint8Array.from([1]),
          },
          sig(0),
        ])
      );
      await expect(
        session.signPsbt(POLICY, HMAC, "cHNidP8BAA==")
      ).resolves.toEqual([sig(0), sig(2)]);
      const [wallet, psbt, options] = mockSigner.signPsbt.mock.calls[0];
      expect(wallet).toMatchObject(POLICY);
      expect(psbt).toEqual("cHNidP8BAA==");
      expect(options).toEqual({ skipOpenApp: true });
    });

    it("signs a message", async () => {
      await expect(
        session.signMessage("m/45'/1'/100'/0/0", "hello")
      ).resolves.toEqual({ v: 31, r: "0x01", s: "0x02" });
      expect(mockSigner.signMessage).toHaveBeenCalledWith(
        "45'/1'/100'/0/0",
        "hello",
        { skipOpenApp: true }
      );
    });

    it("maps device errors from signer actions", async () => {
      mockSigner.signPsbt.mockReturnValue({
        observable: of({
          status: "error",
          error: { _tag: "BtcAppCommandError", errorCode: "6985" },
        }),
        cancel: vi.fn(),
      });
      const error = await session
        .signPsbt(POLICY, HMAC, "cHNidP8BAA==")
        .catch((e) => e);
      expect(error).toBeInstanceOf(LedgerError);
      expect(error.statusCode).toEqual(0x6985);
    });

    it("maps synchronous signer failures (e.g. unplugged device)", async () => {
      mockSigner.getMasterFingerprint.mockImplementation(() => {
        throw { _tag: "DeviceSessionNotFound" };
      });
      await expect(session.getMasterFingerprint()).rejects.toMatchObject({
        tag: "DeviceSessionNotFound",
        message: expect.stringMatching(/disconnected/),
      });
    });

    it("sends raw APDUs", async () => {
      const response = await session.sendApdu(Uint8Array.from([0xe0, 0x01]));
      expect(response.statusCode).toEqual(Uint8Array.from([0x90, 0x00]));
      expect(mockDmk.sendApdu).toHaveBeenCalledWith({
        sessionId: "session-1",
        apdu: Uint8Array.from([0xe0, 0x01]),
      });
    });
  });

  describe("device setup actions", () => {
    let session: Awaited<ReturnType<typeof openLedgerSession>>;

    const app = (versionName: string, version: string) => ({
      versionName,
      version,
    });

    function lastDeviceAction() {
      const calls = mockDmk.executeDeviceAction.mock.calls;
      return calls[calls.length - 1][0];
    }

    beforeEach(async () => {
      session = await openLedgerSession();
    });

    afterEach(async () => {
      await session.close();
    });

    it("runs the genuine check from the dashboard", async () => {
      const onInteraction = vi.fn();
      await session.close();
      const withListener = await openLedgerSession({ onInteraction });
      mockDmk.executeDeviceAction.mockReturnValue({
        observable: of(
          {
            status: "pending",
            intermediateValue: {
              requiredUserInteraction: "allow-secure-connection",
            },
          },
          { status: "completed", output: { isGenuine: true } }
        ),
        cancel: vi.fn(),
      });
      await expect(withListener.genuineCheck()).resolves.toBe(true);
      await withListener.close();
      const { sessionId, deviceAction } = lastDeviceAction();
      expect(sessionId).toEqual("session-1");
      expect(deviceAction.constructor.name).toEqual("GenuineCheckDeviceAction");
      expect(deviceAction.args).toEqual({ input: {} });
      expect(onInteraction.mock.calls.map(([prompt]) => prompt)).toEqual([
        "allow-secure-connection",
      ]);
    });

    it("reports a device that isn't genuine", async () => {
      mockDmk.executeDeviceAction.mockReturnValue(
        completed({ isGenuine: false })
      );
      await expect(session.genuineCheck()).resolves.toBe(false);
    });

    it("installs or updates apps to the latest version and reports progress", async () => {
      const plan = (currentIndex: number, currentProgress: number) => ({
        status: "pending",
        intermediateValue: {
          requiredUserInteraction: "none",
          step: "os.installOrUpdateApps.steps.installApplication",
          installPlan: {
            installPlan: [app("Bitcoin Test", "2.4.1")],
            alreadyInstalled: [],
            missingApplications: [],
            currentIndex,
            currentProgress,
          },
        },
      });
      mockDmk.executeDeviceAction.mockReturnValue({
        observable: of(
          {
            status: "pending",
            intermediateValue: {
              requiredUserInteraction: "none",
              step: "os.installOrUpdateApps.steps.updateDeviceMetadata",
              installPlan: null,
            },
          },
          plan(0, 0),
          plan(0, 0.5),
          plan(0, 1),
          // past the end of the plan once the last app is done
          plan(1, 0),
          {
            status: "completed",
            output: {
              successfullyInstalled: [app("Bitcoin Test", "2.4.1")],
              alreadyInstalled: [],
              missingApplications: [],
            },
          }
        ),
        cancel: vi.fn(),
      });
      const onProgress = vi.fn();
      await expect(
        session.installOrUpdateApps(["Bitcoin Test"], onProgress)
      ).resolves.toEqual({
        installed: [{ name: "Bitcoin Test", version: "2.4.1" }],
        alreadyInstalled: [],
      });
      const { deviceAction } = lastDeviceAction();
      expect(deviceAction.constructor.name).toEqual(
        "InstallOrUpdateAppsDeviceAction"
      );
      expect(deviceAction.args).toEqual({
        input: {
          applications: [
            { name: "Bitcoin Test", constraints: [{ minVersion: "latest" }] },
          ],
          allowMissingApplication: false,
        },
      });
      expect(onProgress.mock.calls.map(([p]) => p)).toEqual(
        [0, 0.5, 1].map((progress) => ({
          appName: "Bitcoin Test",
          appIndex: 0,
          appCount: 1,
          progress,
        }))
      );
    });

    it("reports apps that were already up to date", async () => {
      mockDmk.executeDeviceAction.mockReturnValue(
        completed({
          successfullyInstalled: [],
          alreadyInstalled: ["Bitcoin"],
          missingApplications: [],
        })
      );
      await expect(session.installOrUpdateApps(["Bitcoin"])).resolves.toEqual({
        installed: [],
        alreadyInstalled: ["Bitcoin"],
      });
    });

    it.each([
      [{ _tag: "OutOfMemoryDAError" }, /enough space/],
      [{ _tag: "RefusedByUserDAError" }, /rejected/],
      [
        { _tag: "SecureChannelError", errorType: "WebSocketError" },
        /reach Ledger's servers/,
      ],
    ])("maps install errors (%o)", async (error, message) => {
      mockDmk.executeDeviceAction.mockReturnValue({
        observable: of({ status: "error", error }),
        cancel: vi.fn(),
      });
      const err = await session.installOrUpdateApps(["Bitcoin"]).catch((e) => e);
      expect(err).toBeInstanceOf(LedgerError);
      expect(err.message).toMatch(message);
    });

    it("reads firmware and app versions with available updates", async () => {
      mockDmk.executeDeviceAction.mockReturnValue(
        completed({
          firmwareVersion: { mcu: "5.24", bootloader: "1.16", os: "1.4.0" },
          firmwareUpdateContext: {
            currentFirmware: { version: "1.4.0" },
            availableUpdate: {
              finalFirmware: { version: "1.5.0" },
              mcuUpdateRequired: false,
            },
          },
          applications: [
            app("Bitcoin Test", "2.3.0"),
            app("Ethereum", "1.19.1"),
          ],
          applicationsUpdates: [app("Bitcoin Test", "2.4.1")],
          installedLanguages: [],
          catalog: { applications: [], languagePackages: [] },
          customImage: {},
        })
      );
      await expect(session.getDeviceInfo()).resolves.toEqual({
        model: "Ledger Nano S Plus",
        firmwareVersion: "1.4.0",
        firmwareUpdate: "1.5.0",
        apps: [
          { name: "Bitcoin Test", version: "2.3.0", update: "2.4.1" },
          { name: "Ethereum", version: "1.19.1", update: null },
        ],
      });
      const { deviceAction } = lastDeviceAction();
      expect(deviceAction.constructor.name).toEqual(
        "GetDeviceMetadataDeviceAction"
      );
      expect(deviceAction.args).toEqual({ input: { useSecureChannel: true } });
    });

    it("reports no firmware update when the firmware is current", async () => {
      mockDmk.executeDeviceAction.mockReturnValue(
        completed({
          firmwareVersion: { os: "1.5.0" },
          firmwareUpdateContext: { currentFirmware: { version: "1.5.0" } },
          applications: [],
          applicationsUpdates: [],
        })
      );
      await expect(session.getDeviceInfo()).resolves.toMatchObject({
        firmwareVersion: "1.5.0",
        firmwareUpdate: null,
        apps: [],
      });
    });

    it("maps a device that hasn't been set up yet", async () => {
      mockDmk.executeDeviceAction.mockReturnValue({
        observable: of({
          status: "error",
          error: { _tag: "DeviceNotOnboardedError" },
        }),
        cancel: vi.fn(),
      });
      await expect(session.genuineCheck()).rejects.toMatchObject({
        tag: "DeviceNotOnboardedError",
        message: expect.stringMatching(/choose a PIN/),
      });
    });
  });
});
