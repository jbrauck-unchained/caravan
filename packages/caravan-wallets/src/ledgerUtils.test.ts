import { Network, TEST_FIXTURES } from "@caravan/bitcoin";
import { verifyMessageSignature } from "@caravan/messages";
import { Subject, of, throwError } from "rxjs";

import { wrapSdkError } from "./errors";
import {
  LEDGER_ERROR_TAGS,
  LedgerError,
  assertBitcoinAppSupported,
  bitcoinAppsForNetwork,
  compareVersions,
  expectedBitcoinAppName,
  isExpectedBitcoinApp,
  normalizeLedgerSignature,
  productNameForModel,
  runDeviceAction,
  toDmkPath,
  toLedgerError,
} from "./ledgerUtils";

describe("ledgerUtils", () => {
  describe("toDmkPath", () => {
    it("strips the leading m/", () => {
      expect(toDmkPath("m/48'/0'/0'/2'")).toEqual("48'/0'/0'/2'");
    });

    it("converts h-hardened segments to apostrophes", () => {
      expect(toDmkPath("m/48h/1h/0h/2h/0/7")).toEqual("48'/1'/0'/2'/0/7");
      expect(toDmkPath("m/45H/0")).toEqual("45'/0");
    });

    it("leaves already-converted paths alone", () => {
      expect(toDmkPath("84'/0'/0'")).toEqual("84'/0'/0'");
    });

    it("ignores surrounding whitespace and empty segments", () => {
      expect(toDmkPath(" m/45'//0/ ")).toEqual("45'/0");
    });
  });

  describe("LedgerError", () => {
    it("is an Error with a numeric status code for hex error codes", () => {
      const err = new LedgerError({
        message: "nope",
        tag: "BtcAppCommandError",
        errorCode: "6985",
      });
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(LedgerError);
      expect(err.name).toEqual("LedgerError");
      expect(err.statusCode).toEqual(0x6985);
    });

    it("has no status code for non-hex error codes", () => {
      const err = new LedgerError({ message: "x", tag: "t", errorCode: "x" });
      expect(err.statusCode).toBeUndefined();
    });
  });

  describe("toLedgerError", () => {
    it("passes LedgerErrors through", () => {
      const err = new LedgerError({ message: "x", tag: "t" });
      expect(toLedgerError(err)).toBe(err);
    });

    it.each([
      [{ _tag: "BtcAppCommandError", errorCode: "6985" }, /rejected/, 0x6985],
      [{ _tag: "ActionRefusedError", errorCode: "5501" }, /declined/, 0x5501],
      [{ _tag: "DeviceLockedError", errorCode: "5515" }, /locked/, 0x5515],
      [
        { _tag: "OpenAppCommandError", errorCode: "6807" },
        /not installed/,
        0x6807,
      ],
      [
        { _tag: "BtcAppCommandError", errorCode: "b008" },
        /registration/,
        0xb008,
      ],
      [
        { _tag: "BtcAppCommandError", errorCode: "B007" },
        /registration/,
        0xb007,
      ],
    ])("maps %o by error code", (dmkError, message, statusCode) => {
      const err = toLedgerError(dmkError);
      expect(err.message).toMatch(message);
      expect(err.tag).toEqual(dmkError._tag);
      expect(err.statusCode).toEqual(statusCode);
      expect(err.cause).toBe(dmkError);
    });

    it.each([
      ["DeviceLockedError", /locked/],
      ["RefusedByUserDAError", /rejected/],
      ["NoAccessibleDeviceError", /select it in your browser/],
      ["WebHidTransportNotSupportedError", /Chrome, Edge or Brave/],
      ["DeviceDisconnectedWhileSendingError", /disconnected/],
      ["DeviceSessionNotFound", /disconnected/],
      ["DeviceNotRecognizedError", /wasn't recognized/],
      ["SendApduTimeoutError", /Timed out/],
      ["DeviceNotOnboardedError", /choose a PIN/],
      ["OutOfMemoryDAError", /enough space/],
      ["UnsupportedFirmwareDAError", /firmware is too old/],
      ["UnsupportedApplicationDAError", /isn't available/],
      ["WebSocketConnectionError", /reach Ledger's servers/],
      ["FetchError", /reach Ledger's servers/],
    ])("maps the %s tag", (tag, message) => {
      const err = toLedgerError({ _tag: tag });
      expect(err.tag).toEqual(tag);
      expect(err.message).toMatch(message);
    });

    it.each([
      ["WebSocketError", /reach Ledger's servers/],
      ["WebSocketClosed", /reach Ledger's servers/],
      ["InvalidConnection", /reach Ledger's servers/],
      ["ServerError", /servers reported an error/],
      ["Transport", /disconnected/],
    ])("maps a SecureChannelError of type %s", (errorType, message) => {
      const err = toLedgerError({ _tag: "SecureChannelError", errorType });
      expect(err.tag).toEqual("SecureChannelError");
      expect(err.message).toMatch(message);
    });

    it("falls back for other SecureChannelError types", () => {
      expect(
        toLedgerError({
          _tag: "SecureChannelError",
          errorType: "InvalidServerData",
        }).message
      ).toEqual("Ledger error: SecureChannelError");
    });

    it("falls back to the DMK message, then the original error message", () => {
      expect(
        toLedgerError({ _tag: "SomethingNew", message: "kaboom" }).message
      ).toEqual("Ledger error: kaboom");
      expect(
        toLedgerError({
          _tag: "UnknownDeviceExchangeError",
          originalError: new Error("inner"),
        }).message
      ).toEqual("Ledger error: inner");
    });

    it("handles plain errors and strings", () => {
      const fromError = toLedgerError(new Error("plain"));
      expect(fromError.tag).toEqual(LEDGER_ERROR_TAGS.UNKNOWN);
      expect(fromError.message).toEqual("Ledger error: plain");
      expect(toLedgerError("text").message).toEqual("Ledger error: text");
    });

    it("produces errors that wrapSdkError classifies as rejections", () => {
      const rejected = wrapSdkError(
        "ledger",
        toLedgerError({ _tag: "BtcAppCommandError", errorCode: "6985" })
      );
      expect(rejected.kind).toEqual("DeviceRejected");
      const declined = wrapSdkError(
        "ledger",
        toLedgerError({ _tag: "ActionRefusedError", errorCode: "5501" })
      );
      expect(declined.kind).toEqual("DeviceRejected");
      const locked = wrapSdkError(
        "ledger",
        toLedgerError({ _tag: "DeviceLockedError" })
      );
      expect(locked.kind).toEqual("TransportError");
    });
  });

  describe("Bitcoin app selection", () => {
    it("expects Bitcoin on mainnet and Bitcoin Test elsewhere", () => {
      expect(expectedBitcoinAppName(Network.MAINNET)).toEqual("Bitcoin");
      expect(expectedBitcoinAppName(Network.TESTNET)).toEqual("Bitcoin Test");
      expect(expectedBitcoinAppName(Network.REGTEST)).toEqual("Bitcoin Test");
      expect(expectedBitcoinAppName(Network.SIGNET)).toEqual("Bitcoin Test");
      expect(expectedBitcoinAppName()).toBeNull();
      expect(expectedBitcoinAppName(null)).toBeNull();
    });

    it("installs Bitcoin on mainnet or an unknown network, Bitcoin Test elsewhere", () => {
      expect(bitcoinAppsForNetwork(Network.MAINNET)).toEqual(["Bitcoin"]);
      expect(bitcoinAppsForNetwork()).toEqual(["Bitcoin"]);
      expect(bitcoinAppsForNetwork(null)).toEqual(["Bitcoin"]);
      expect(bitcoinAppsForNetwork(Network.TESTNET)).toEqual(["Bitcoin Test"]);
      expect(bitcoinAppsForNetwork(Network.REGTEST)).toEqual(["Bitcoin Test"]);
      expect(bitcoinAppsForNetwork(Network.SIGNET)).toEqual(["Bitcoin Test"]);
    });

    it("accepts either Bitcoin app when the network is unknown", () => {
      expect(isExpectedBitcoinApp("Bitcoin")).toBe(true);
      expect(isExpectedBitcoinApp("Bitcoin Test")).toBe(true);
      expect(isExpectedBitcoinApp("BOLOS")).toBe(false);
      expect(isExpectedBitcoinApp("Bitcoin", Network.TESTNET)).toBe(false);
      expect(isExpectedBitcoinApp("Bitcoin Test", Network.TESTNET)).toBe(true);
    });
  });

  describe("compareVersions", () => {
    it("compares semantic versions numerically", () => {
      expect(compareVersions("2.1.0", "2.1.0")).toEqual(0);
      expect(compareVersions("2.0.6", "2.1.0")).toBeLessThan(0);
      expect(compareVersions("2.10.0", "2.9.9")).toBeGreaterThan(0);
      expect(compareVersions("1.6", "2.1.0")).toBeLessThan(0);
      expect(compareVersions("2.1.0-rc1", "2.1.0")).toEqual(0);
    });
  });

  describe("assertBitcoinAppSupported", () => {
    it("accepts the Bitcoin apps from 2.1.0", () => {
      expect(() =>
        assertBitcoinAppSupported({ name: "Bitcoin", version: "2.1.0" })
      ).not.toThrow();
      expect(() =>
        assertBitcoinAppSupported({ name: "Bitcoin Test", version: "2.4.1" })
      ).not.toThrow();
    });

    it("rejects apps older than 2.1.0", () => {
      expect(() =>
        assertBitcoinAppSupported({ name: "Bitcoin", version: "2.0.6" })
      ).toThrow(/version 2\.0\.6.*2\.1\.0 or later/);
    });

    it("rejects the legacy Bitcoin app", () => {
      try {
        assertBitcoinAppSupported({ name: "Bitcoin Legacy", version: "2.2.0" });
        throw new Error("expected to throw");
      } catch (e) {
        expect(e).toBeInstanceOf(LedgerError);
        expect((e as LedgerError).tag).toEqual(
          LEDGER_ERROR_TAGS.UNSUPPORTED_APP
        );
      }
    });
  });

  describe("productNameForModel", () => {
    it("names every model the DMK knows", () => {
      expect(productNameForModel("nanoS")).toEqual("Ledger Nano S");
      expect(productNameForModel("nanoSP")).toEqual("Ledger Nano S Plus");
      expect(productNameForModel("nanoX")).toEqual("Ledger Nano X");
      expect(productNameForModel("stax")).toEqual("Ledger Stax");
      expect(productNameForModel("flex")).toEqual("Ledger Flex");
      expect(productNameForModel("apexp")).toEqual("Ledger Nano Gen5");
    });

    it("falls back to the given name, then the model id", () => {
      expect(productNameForModel("future", "Ledger Future")).toEqual(
        "Ledger Future"
      );
      expect(productNameForModel("future")).toEqual("Ledger (future)");
    });
  });

  describe("normalizeLedgerSignature", () => {
    const FIXTURE = TEST_FIXTURES.multisigs[0];
    const SIG = Buffer.from(FIXTURE.signedMessages.bip137, "base64");
    // the fixture's header byte is in the P2WPKH range (39 + recid)
    const RECID = SIG[0] - 39;
    const R = SIG.subarray(1, 33).toString("hex");
    const S = SIG.subarray(33, 65).toString("hex");

    it.each([
      ["a bare recovery id", RECID],
      ["an uncompressed P2PKH header byte", 27 + RECID],
      ["a compressed P2PKH header byte (Bitcoin app)", 31 + RECID],
    ])("normalizes v given as %s", (_label, v) => {
      expect(normalizeLedgerSignature({ v, r: R, s: S })).toEqual(
        FIXTURE.signedMessages.bip137
      );
    });

    it("strips 0x prefixes from r and s", () => {
      expect(
        normalizeLedgerSignature({ v: 31 + RECID, r: `0x${R}`, s: `0x${S}` })
      ).toEqual(FIXTURE.signedMessages.bip137);
    });

    it("pads r and s to 32 bytes", () => {
      const sig = Buffer.from(
        normalizeLedgerSignature({ v: 0, r: "01", s: "0x02" }),
        "base64"
      );
      expect(sig.length).toEqual(65);
      expect(sig[0]).toEqual(39);
      expect(sig[32]).toEqual(1);
      expect(sig[64]).toEqual(2);
    });

    it("produces a signature that verifies against the cosigner pubkey", () => {
      expect(
        verifyMessageSignature({
          message: FIXTURE.signedMessages.message,
          pubkey: FIXTURE.publicKey,
          signature: normalizeLedgerSignature({ v: 31 + RECID, r: R, s: S }),
        })
      ).toBe(true);
    });

    it("rejects out-of-range recovery values", () => {
      expect(() => normalizeLedgerSignature({ v: 9, r: R, s: S })).toThrow(
        /recovery value/
      );
    });
  });

  describe("runDeviceAction", () => {
    const pending = (requiredUserInteraction: string, step?: string) => ({
      status: "pending",
      intermediateValue: { requiredUserInteraction, step },
    });

    it("resolves with the output of the completed state", async () => {
      const action = {
        observable: of(pending("none"), { status: "completed", output: 42 }),
        cancel: vi.fn(),
      };
      await expect(runDeviceAction(action)).resolves.toEqual(42);
    });

    it("reports each new required user interaction once", async () => {
      const onInteraction = vi.fn();
      const action = {
        observable: of(
          pending("none"),
          pending("unlock-device", "os.openApp.steps.getDeviceStatus"),
          pending("unlock-device", "os.openApp.steps.getDeviceStatus"),
          pending("sign-transaction", "signer.btc.steps.signPsbt"),
          { status: "completed", output: "done" }
        ),
        cancel: vi.fn(),
      };
      await runDeviceAction(action, onInteraction);
      expect(onInteraction.mock.calls).toEqual([
        ["unlock-device", "os.openApp.steps.getDeviceStatus"],
        ["sign-transaction", "signer.btc.steps.signPsbt"],
      ]);
    });

    it("passes every pending intermediate value to onIntermediate", async () => {
      const onIntermediate = vi.fn();
      const progress = (currentProgress: number) => ({
        status: "pending",
        intermediateValue: {
          requiredUserInteraction: "none",
          installPlan: { currentIndex: 0, currentProgress },
        },
      });
      const action = {
        observable: of(
          { status: "not-started" },
          progress(0),
          progress(0.5),
          progress(0.5),
          { status: "completed", output: "done" }
        ),
        cancel: vi.fn(),
      };
      await runDeviceAction(action, vi.fn(), onIntermediate);
      expect(
        onIntermediate.mock.calls.map(
          ([value]) => value.installPlan.currentProgress
        )
      ).toEqual([0, 0.5, 0.5]);
    });

    it("rejects with a mapped LedgerError on an error state", async () => {
      const action = {
        observable: of({
          status: "error",
          error: { _tag: "BtcAppCommandError", errorCode: "6985" },
        }),
        cancel: vi.fn(),
      };
      await expect(runDeviceAction(action)).rejects.toMatchObject({
        name: "LedgerError",
        statusCode: 0x6985,
      });
    });

    it("rejects when the action is stopped", async () => {
      const action = {
        observable: of({ status: "stopped" }),
        cancel: vi.fn(),
      };
      await expect(runDeviceAction(action)).rejects.toMatchObject({
        tag: LEDGER_ERROR_TAGS.STOPPED,
      });
    });

    it("rejects when the observable errors", async () => {
      const action = {
        observable: throwError(() => ({ _tag: "DeviceSessionNotFound" })),
        cancel: vi.fn(),
      };
      await expect(runDeviceAction(action)).rejects.toMatchObject({
        tag: "DeviceSessionNotFound",
      });
    });

    it("rejects when the observable completes without a result", async () => {
      const action = { observable: of(pending("none")), cancel: vi.fn() };
      await expect(runDeviceAction(action)).rejects.toMatchObject({
        tag: LEDGER_ERROR_TAGS.STOPPED,
      });
    });

    it("unsubscribes once the action settles", async () => {
      const subject = new Subject<any>();
      const promise = runDeviceAction({ observable: subject, cancel: vi.fn() });
      subject.next({ status: "completed", output: "ok" });
      await expect(promise).resolves.toEqual("ok");
      await Promise.resolve();
      expect(subject.observed).toBe(false);
    });
  });
});
