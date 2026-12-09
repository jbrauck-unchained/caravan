import { Network } from "@caravan/bitcoin";

import { ACTIVE, INFO, PENDING, WARNING } from "./interaction";
import { openLedgerSession } from "./ledgerKit";
import {
  LEDGER_SETUP_STEPS,
  LedgerGenuineCheck,
  LedgerGetDeviceInfo,
  LedgerInstallBitcoinApp,
  LedgerSetupDevice,
} from "./ledgerSetup";
import { LEDGER_ERROR_TAGS, LedgerError, LedgerSession } from "./ledgerUtils";

vi.mock("./ledgerKit", () => ({ openLedgerSession: vi.fn() }));

const mockedOpenLedgerSession = vi.mocked(openLedgerSession);

type FakeSession = { [K in keyof LedgerSession]: any };

const DEVICE_INFO = {
  model: "Ledger Nano S Plus",
  firmwareVersion: "1.4.0",
  firmwareUpdate: null,
  apps: [{ name: "Bitcoin Test", version: "2.4.1", update: null }],
};

function fakeSession(): FakeSession {
  return {
    deviceModel: { id: "nanoSP", productName: "Ledger Nano S Plus" },
    ensureBitcoinApp: vi.fn(),
    getAppAndVersion: vi.fn(),
    sendApdu: vi.fn(),
    getExtendedPublicKey: vi.fn(),
    getMasterFingerprint: vi.fn(),
    registerWallet: vi.fn(),
    getWalletAddress: vi.fn(),
    signPsbt: vi.fn(),
    signMessage: vi.fn(),
    getDeviceInfo: vi.fn().mockResolvedValue(DEVICE_INFO),
    genuineCheck: vi.fn().mockResolvedValue(true),
    installOrUpdateApps: vi.fn().mockResolvedValue({
      installed: [{ name: "Bitcoin Test", version: "2.4.1" }],
      alreadyInstalled: [],
    }),
    close: vi.fn().mockResolvedValue(null),
  };
}

let session: FakeSession;

beforeEach(() => {
  session = fakeSession();
  mockedOpenLedgerSession.mockReset();
  mockedOpenLedgerSession.mockResolvedValue(session as LedgerSession);
});

function expectOneSession() {
  expect(mockedOpenLedgerSession).toHaveBeenCalledTimes(1);
  expect(session.close).toHaveBeenCalledTimes(1);
}

function itHasSetupMessages(interactionBuilder: () => any) {
  it.each([
    [PENDING, "ledger.setup.onboarding", "choose a PIN"],
    [PENDING, "ledger.setup.dashboard", "will be closed"],
    [PENDING, "ledger.setup.secure", "allow a secure connection"],
    [ACTIVE, "ledger.setup.active", "connected and unlocked"],
  ])("has a %s %s message", (state, code, text) => {
    expect(
      interactionBuilder().hasMessagesFor({ state, level: INFO, code, text })
    ).toBe(true);
  });

  it("doesn't ask the user to open the Bitcoin app or the dashboard", () => {
    const interaction = interactionBuilder();
    expect(interaction.hasMessagesFor({ code: "ledger.app.bitcoin" })).toBe(
      false
    );
    expect(interaction.hasMessagesFor({ code: "ledger.app.dashboard" })).toBe(
      false
    );
  });
}

describe("ledgerSetup", () => {
  describe("LedgerGetDeviceInfo", () => {
    itHasSetupMessages(() => new LedgerGetDeviceInfo());

    it("returns the device info in one session", async () => {
      await expect(new LedgerGetDeviceInfo().run()).resolves.toEqual(
        DEVICE_INFO
      );
      expectOneSession();
    });
  });

  describe("LedgerGenuineCheck", () => {
    itHasSetupMessages(() => new LedgerGenuineCheck());

    it("reports a genuine device", async () => {
      await expect(new LedgerGenuineCheck().run()).resolves.toEqual({
        isGenuine: true,
      });
      expectOneSession();
    });

    it("reports a device that isn't genuine without throwing", async () => {
      session.genuineCheck.mockResolvedValue(false);
      await expect(new LedgerGenuineCheck().run()).resolves.toEqual({
        isGenuine: false,
      });
    });
  });

  describe("LedgerInstallBitcoinApp", () => {
    itHasSetupMessages(() => new LedgerInstallBitcoinApp());

    it("has a message about installs taking a while", () => {
      expect(
        new LedgerInstallBitcoinApp().hasMessagesFor({
          state: PENDING,
          level: INFO,
          code: "ledger.setup.install",
          text: "can take a minute",
        })
      ).toBe(true);
    });

    it.each([
      [Network.MAINNET, "Bitcoin"],
      [Network.TESTNET, "Bitcoin Test"],
      [Network.REGTEST, "Bitcoin Test"],
      [Network.SIGNET, "Bitcoin Test"],
      [null, "Bitcoin"],
    ])("installs the right app for %s", async (network, appName) => {
      const onProgress = vi.fn();
      await new LedgerInstallBitcoinApp({ network, onProgress }).run();
      expect(session.installOrUpdateApps).toHaveBeenCalledWith(
        [appName],
        onProgress
      );
      expectOneSession();
    });

    it("closes the session when the install fails", async () => {
      session.installOrUpdateApps.mockRejectedValue(
        new LedgerError({ tag: "OutOfMemoryDAError", message: "full" })
      );
      await expect(new LedgerInstallBitcoinApp().run()).rejects.toThrow("full");
      expectOneSession();
    });
  });

  describe("LedgerSetupDevice", () => {
    itHasSetupMessages(() => new LedgerSetupDevice());

    it("warns that a device failing the genuine check is left alone", () => {
      expect(
        new LedgerSetupDevice().hasMessagesFor({
          state: PENDING,
          level: WARNING,
          code: "ledger.setup.genuine",
        })
      ).toBe(true);
    });

    it("checks, installs, then reads the device in one session", async () => {
      const order: string[] = [];
      session.genuineCheck.mockImplementation(async () => {
        order.push("genuineCheck");
        return true;
      });
      session.installOrUpdateApps.mockImplementation(async () => {
        order.push("installOrUpdateApps");
        return { installed: [], alreadyInstalled: ["Bitcoin Test"] };
      });
      session.getDeviceInfo.mockImplementation(async () => {
        order.push("getDeviceInfo");
        return { ...DEVICE_INFO, firmwareUpdate: "1.5.0" };
      });
      const onStep = vi.fn();
      const onProgress = vi.fn();

      const result = await new LedgerSetupDevice({
        network: Network.TESTNET,
        onStep,
        onProgress,
      }).run();

      expect(order).toEqual([
        "genuineCheck",
        "installOrUpdateApps",
        "getDeviceInfo",
      ]);
      expect(onStep.mock.calls.map(([step]) => step)).toEqual([
        LEDGER_SETUP_STEPS.GENUINE_CHECK,
        LEDGER_SETUP_STEPS.INSTALL_APP,
        LEDGER_SETUP_STEPS.DEVICE_INFO,
      ]);
      expect(session.installOrUpdateApps).toHaveBeenCalledWith(
        ["Bitcoin Test"],
        onProgress
      );
      expect(result).toEqual({
        isGenuine: true,
        installed: [],
        alreadyInstalled: ["Bitcoin Test"],
        device: { ...DEVICE_INFO, firmwareUpdate: "1.5.0" },
        firmwareUpdate: "1.5.0",
      });
      expectOneSession();
    });

    it("installs the mainnet app on mainnet", async () => {
      await new LedgerSetupDevice({ network: Network.MAINNET }).run();
      expect(session.installOrUpdateApps.mock.calls[0][0]).toEqual([
        "Bitcoin",
      ]);
    });

    it("stops before installing anything on a device that isn't genuine", async () => {
      session.genuineCheck.mockResolvedValue(false);
      const error = await new LedgerSetupDevice().run().catch((e) => e);
      expect(error).toBeInstanceOf(LedgerError);
      expect(error.tag).toEqual(LEDGER_ERROR_TAGS.NOT_GENUINE);
      expect(error.message).toMatch(/genuine check/);
      expect(session.installOrUpdateApps).not.toHaveBeenCalled();
      expect(session.getDeviceInfo).not.toHaveBeenCalled();
      expectOneSession();
    });

    it("closes the session when a step fails", async () => {
      session.getDeviceInfo.mockRejectedValue(
        new LedgerError({ tag: "FetchError", message: "offline" })
      );
      await expect(new LedgerSetupDevice().run()).rejects.toThrow("offline");
      expectOneSession();
    });

    it("forwards device prompts to onDeviceInteraction", async () => {
      mockedOpenLedgerSession.mockImplementation(async ({ onInteraction }) => {
        onInteraction?.("allow-secure-connection");
        return session as LedgerSession;
      });
      const interaction = new LedgerSetupDevice();
      interaction.onDeviceInteraction = vi.fn();
      await interaction.run();
      expect(
        vi.mocked(interaction.onDeviceInteraction!).mock.calls[0][0]
      ).toEqual("allow-secure-connection");
    });

    it("is busy-guarded by the shared session lock", async () => {
      mockedOpenLedgerSession.mockRejectedValue(
        new LedgerError({ tag: LEDGER_ERROR_TAGS.BUSY, message: "busy" })
      );
      await expect(new LedgerSetupDevice().run()).rejects.toMatchObject({
        tag: LEDGER_ERROR_TAGS.BUSY,
      });
      expect(session.genuineCheck).not.toHaveBeenCalled();
    });
  });
});
