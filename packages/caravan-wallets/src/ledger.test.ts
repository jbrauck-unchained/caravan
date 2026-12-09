import {
  ExtendedPublicKey,
  Network,
  TEST_FIXTURES,
  getPsbtVersionNumber,
} from "@caravan/bitcoin";
import { BraidDetails, braidDetailsToWalletConfig } from "@caravan/multisig";
import { Psbt } from "bitcoinjs-lib-v5";

import { PENDING, ACTIVE, INFO, WARNING, ERROR } from "./interaction";
import {
  LEDGER,
  LEDGER_V2,
  LedgerGetMetadata,
  LedgerExportPublicKey,
  LedgerExportExtendedPublicKey,
  LedgerSignMessage,
  LedgerRegisterWalletPolicy,
  LedgerConfirmMultisigAddress,
  LedgerV2SignMultisigTransaction,
  LedgerSignatures,
} from "./ledger";
import { openLedgerSession } from "./ledgerKit";
import { LedgerError, LedgerSession, toLedgerError } from "./ledgerUtils";

import {
  ExportPublicKey,
  SignMultisigTransaction,
  ConfirmMultisigAddress,
  RegisterWalletPolicy,
} from "./index";

vi.mock("./ledgerKit", () => ({ openLedgerSession: vi.fn() }));

const mockedOpenLedgerSession = vi.mocked(openLedgerSession);

type FakeSession = { [K in keyof LedgerSession]: any };

function fakeSession(): FakeSession {
  return {
    deviceModel: { id: "nanoSP", productName: "Ledger Nano S Plus" },
    ensureBitcoinApp: vi
      .fn()
      .mockResolvedValue({ name: "Bitcoin Test", version: "2.4.1" }),
    getAppAndVersion: vi
      .fn()
      .mockResolvedValue({ name: "Bitcoin Test", version: "2.4.1" }),
    sendApdu: vi.fn(),
    getExtendedPublicKey: vi.fn(),
    getMasterFingerprint: vi.fn().mockResolvedValue("f57ec65d"),
    registerWallet: vi.fn(),
    getWalletAddress: vi.fn(),
    signPsbt: vi.fn(),
    signMessage: vi.fn(),
    getDeviceInfo: vi.fn(),
    genuineCheck: vi.fn(),
    installOrUpdateApps: vi.fn(),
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

function itHasStandardMessages(interactionBuilder) {
  it("has a message about ensuring your device is plugged in", () => {
    expect(
      interactionBuilder().hasMessagesFor({
        state: PENDING,
        level: INFO,
        code: "device.setup",
        text: "plug in and unlock",
      })
    ).toBe(true);
  });

  it("has a message about selecting the device in the browser", () => {
    expect(
      interactionBuilder().hasMessagesFor({
        state: PENDING,
        level: INFO,
        code: "ledger.device.select",
        text: "select your Ledger",
      })
    ).toBe(true);
  });

  it("has a message about communicating with your device", () => {
    expect(
      interactionBuilder().hasMessagesFor({
        state: ACTIVE,
        level: INFO,
        code: "device.active",
        text: "Communicating",
      })
    ).toBe(true);
  });
}

function itHasDashboardMessages(interactionBuilder) {
  itHasStandardMessages(interactionBuilder);

  it("has messages about being in the dashboard, not an app", () => {
    expect(
      interactionBuilder().hasMessagesFor({
        state: ACTIVE,
        level: INFO,
        code: "ledger.app.dashboard",
        text: "NOT the Bitcoin app",
      })
    ).toBe(true);
    expect(
      interactionBuilder().hasMessagesFor({
        state: PENDING,
        level: INFO,
        code: "ledger.app.dashboard",
        text: "NOT the Bitcoin app",
      })
    ).toBe(true);
  });
}

function itHasAppMessages(interactionBuilder) {
  itHasStandardMessages(interactionBuilder);

  it("has messages about being in the Bitcoin app", () => {
    expect(
      interactionBuilder().hasMessagesFor({
        state: ACTIVE,
        level: INFO,
        code: "ledger.app.bitcoin",
        text: "opened the Bitcoin app",
      })
    ).toBe(true);
    expect(
      interactionBuilder().hasMessagesFor({
        state: PENDING,
        level: INFO,
        code: "ledger.app.bitcoin",
        text: "open the Bitcoin app",
      })
    ).toBe(true);
  });
}

describe("ledger", () => {
  describe("LedgerGetMetadata", () => {
    function interactionBuilder() {
      return new LedgerGetMetadata();
    }

    // Raw response of the dashboard GET VERSION command for a Nano S
    const RESPONSE = [
      49, 16, 0, 3, 5, 49, 46, 52, 46, 50, 4, 166, 0, 0, 0, 4, 49, 46, 54, 0,
      32, 52, 200, 225, 237, 153, 74, 68, 110, 247, 12, 155, 37, 109, 138, 110,
      1, 235, 148, 154, 186, 75, 24, 185, 249, 163, 155, 127, 56, 120, 37, 49,
      3, 144, 0,
    ];

    itHasDashboardMessages(interactionBuilder);

    describe("parseMetadata", () => {
      it("successfully parses metadata", () => {
        const metadata = interactionBuilder().parseMetadata(RESPONSE);
        expect(metadata).toBeTruthy();
        expect(metadata.spec).toEqual("Nano S v1.4.2 (MCU v1.6)");
        expect(metadata.model).toEqual("Nano S");
        expect(metadata.version).toBeTruthy();
        expect(metadata.version.major).toEqual("1");
        expect(metadata.version.minor).toEqual("4");
        expect(metadata.version.patch).toEqual("2");
        expect(metadata.version.string).toEqual("1.4.2");
        expect(metadata.mcuVersion).toBeTruthy();
        expect(metadata.mcuVersion.major).toEqual("1");
        expect(metadata.mcuVersion.minor).toEqual("6");
        expect(metadata.mcuVersion.string).toEqual("1.6");
      });

      it("throws and logs an error when metadata can't be parsed", () => {
        console.error = vi.fn();
        expect(() => {
          interactionBuilder().parseMetadata([]);
        }).toThrow(/unable to parse/i);
        expect(console.error).toHaveBeenCalled();
      });
    });

    describe("run", () => {
      it("reads the OS version and names the model from the DMK", async () => {
        session.sendApdu.mockResolvedValue({
          data: Uint8Array.from(RESPONSE.slice(0, -2)),
          statusCode: Uint8Array.from([0x90, 0x00]),
        });
        const metadata = await interactionBuilder().run();
        expect(session.sendApdu).toHaveBeenCalledWith(
          Uint8Array.from([0xe0, 0x01, 0x00, 0x00, 0x00])
        );
        expect(metadata.model).toEqual("Nano S Plus");
        expect(metadata.spec).toEqual("Nano S Plus v1.4.2 (MCU v1.6)");
        expect(metadata.version.string).toEqual("1.4.2");
        expect(session.ensureBitcoinApp).not.toHaveBeenCalled();
        expectOneSession();
      });

      it("asks for the dashboard when an app is open", async () => {
        session.sendApdu.mockResolvedValue({
          data: new Uint8Array(),
          statusCode: Uint8Array.from([0x6e, 0x00]),
        });
        await expect(interactionBuilder().run()).rejects.toMatchObject({
          tag: "LedgerNotInDashboard",
          message: expect.stringMatching(/dashboard/),
        });
        expectOneSession();
      });
    });
  });

  describe("LedgerExportPublicKey", () => {
    const XPUB = TEST_FIXTURES.braids[0].extendedPublicKeys[0].base58String;

    function interactionBuilder(
      bip32Path = "m/45'/0'/0'/0/0",
      includeXFP = false
    ) {
      return new LedgerExportPublicKey({
        bip32Path,
        network: Network.TESTNET,
        includeXFP,
      });
    }

    itHasAppMessages(interactionBuilder);

    it("constructor adds error message on invalid bip32path", () => {
      expect(
        interactionBuilder("m/foo").hasMessagesFor({
          state: PENDING,
          level: ERROR,
          code: "ledger.bip32_path.path_error",
        })
      ).toBe(true);
    });

    describe("parsePublicKey", () => {
      it("throws an error when no public key is found", () => {
        expect(() => {
          interactionBuilder().parsePublicKey();
        }).toThrow(/no public key/);
      });

      it("throws and logs an error when the public key can't be compressed", () => {
        console.error = vi.fn();
        expect(() => {
          // @ts-expect-error for a test
          interactionBuilder().parsePublicKey(1);
        }).toThrow(/unable to compress/i);
        expect(console.error).toHaveBeenCalled();
      });

      it("extracts and compresses the public key", () => {
        expect(
          interactionBuilder().parsePublicKey(
            "0429b3e0919adc41a316aad4f41444d9bf3a9b639550f2aa735676ffff25ba3898d6881e81d2e0163348ff07b3a9a3968401572aa79c79e7edb522f41addc8e6ce"
          )
        ).toEqual(
          "0229b3e0919adc41a316aad4f41444d9bf3a9b639550f2aa735676ffff25ba3898"
        );
      });
    });

    describe("run", () => {
      it("returns the public key of the xpub shown on the device", async () => {
        session.getExtendedPublicKey.mockResolvedValue(XPUB);
        const publicKey = await interactionBuilder().run();
        expect(session.ensureBitcoinApp).toHaveBeenCalledWith(Network.TESTNET);
        expect(session.getExtendedPublicKey).toHaveBeenCalledWith(
          "m/45'/0'/0'/0/0",
          { checkOnDevice: true }
        );
        expect(publicKey).toEqual(ExtendedPublicKey.fromBase58(XPUB).pubkey);
        expectOneSession();
      });

      it("includes the root fingerprint in the same session", async () => {
        session.getExtendedPublicKey.mockResolvedValue(XPUB);
        const result = await interactionBuilder("m/45'/0'/0'/0/0", true).run();
        expect(result).toEqual({
          rootFingerprint: "f57ec65d",
          publicKey: ExtendedPublicKey.fromBase58(XPUB).pubkey,
        });
        expectOneSession();
      });
    });
  });

  describe("LedgerExportExtendedPublicKey", () => {
    function interactionBuilder(bip32Path?: string) {
      return new LedgerExportExtendedPublicKey({
        bip32Path: bip32Path || "m/48'/1'/0'/2'",
        network: Network.TESTNET,
        includeXFP: true,
      });
    }

    itHasAppMessages(interactionBuilder);

    it("returns the xpub and root fingerprint from one session", async () => {
      session.getExtendedPublicKey.mockResolvedValue("tpubXYZ");
      const result = await interactionBuilder().run();
      expect(result).toEqual({ xpub: "tpubXYZ", rootFingerprint: "f57ec65d" });
      expect(session.ensureBitcoinApp).toHaveBeenCalledWith(Network.TESTNET);
      expect(session.getExtendedPublicKey).toHaveBeenCalledWith(
        "m/48'/1'/0'/2'",
        { checkOnDevice: true }
      );
      expectOneSession();
    });

    it("closes the session when the device returns an error", async () => {
      session.getExtendedPublicKey.mockRejectedValue(
        toLedgerError({ _tag: "BtcAppCommandError", errorCode: "6985" })
      );
      const error = await interactionBuilder()
        .run()
        .catch((e) => e);
      expect(error).toBeInstanceOf(LedgerError);
      expect(error.message).toMatch(/rejected/);
      expectOneSession();
    });

    it("propagates connection errors without a session to close", async () => {
      mockedOpenLedgerSession.mockRejectedValue(
        toLedgerError({ _tag: "NoAccessibleDeviceError" })
      );
      await expect(interactionBuilder().run()).rejects.toThrow(
        /select it in your browser/
      );
      expect(session.close).not.toHaveBeenCalled();
    });

    it("forwards device prompts to onDeviceInteraction", async () => {
      session.getExtendedPublicKey.mockResolvedValue("tpubXYZ");
      const interaction = interactionBuilder();
      interaction.onDeviceInteraction = vi.fn();
      await interaction.run();
      const { onInteraction } = mockedOpenLedgerSession.mock.calls[0][0]!;
      onInteraction!("verify-address", "step");
      expect(interaction.onDeviceInteraction).toHaveBeenCalledWith(
        "verify-address",
        "step"
      );
    });
  });

  describe("LedgerSignMessage", () => {
    const FIXTURE = TEST_FIXTURES.multisigs[0];
    const EXPECTED_PUBKEY = FIXTURE.publicKey;
    const PATH = FIXTURE.bip32Path;
    const MESSAGE = FIXTURE.signedMessages.message;

    // Decode the BIP-137 fixture into the {v, r, s} shape the DMK returns:
    // `v` is the header byte the Bitcoin app produces (27 + 4 + recid) and
    // r/s are 0x-prefixed hex.
    const FIXTURE_SIG_BYTES = Buffer.from(
      FIXTURE.signedMessages.bip137,
      "base64"
    );
    const RECID = FIXTURE_SIG_BYTES[0] - 39;
    const FIXTURE_R_HEX = FIXTURE_SIG_BYTES.subarray(1, 33).toString("hex");
    const FIXTURE_S_HEX = FIXTURE_SIG_BYTES.subarray(33, 65).toString("hex");

    function interactionBuilder(bip32Path = PATH, message = MESSAGE) {
      return new LedgerSignMessage({
        bip32Path,
        message,
        pubkey: EXPECTED_PUBKEY,
        network: Network.TESTNET,
      });
    }

    itHasAppMessages(interactionBuilder);

    it("constructor adds error message on invalid bip32path", () => {
      expect(
        interactionBuilder("m/foo").hasMessagesFor({
          state: PENDING,
          level: ERROR,
          code: "ledger.bip32_path.path_error",
        })
      ).toBe(true);
    });

    it("normalizes the device signature into BIP-137 base64", async () => {
      session.signMessage.mockResolvedValue({
        v: 31 + RECID,
        r: `0x${FIXTURE_R_HEX}`,
        s: `0x${FIXTURE_S_HEX}`,
      });

      const entry = await interactionBuilder().run();

      expect(session.ensureBitcoinApp).toHaveBeenCalledWith(Network.TESTNET);
      expect(session.signMessage).toHaveBeenCalledWith(PATH, MESSAGE);
      expect(entry).toEqual({
        bip32Path: PATH,
        pubkey: EXPECTED_PUBKEY,
        signature: FIXTURE.signedMessages.bip137,
      });
      expectOneSession();
    });

    it("throws MalformedResponse if the device returns a non-verifying sig", async () => {
      session.signMessage.mockResolvedValue({
        v: 31,
        r: "00".repeat(32),
        s: "00".repeat(32),
      });

      await expect(interactionBuilder().run()).rejects.toMatchObject({
        kind: "MalformedResponse",
        keystore: "ledger",
      });
      expectOneSession();
    });

    it("wraps a rejection on the device (0x6985) as DeviceRejected", async () => {
      session.signMessage.mockRejectedValue(
        toLedgerError({ _tag: "BtcAppCommandError", errorCode: "6985" })
      );

      await expect(interactionBuilder().run()).rejects.toMatchObject({
        kind: "DeviceRejected",
        keystore: "ledger",
      });
    });

    it("wraps other device errors as TransportError", async () => {
      session.signMessage.mockRejectedValue(
        toLedgerError({ _tag: "DeviceDisconnectedWhileSendingError" })
      );

      await expect(interactionBuilder().run()).rejects.toMatchObject({
        kind: "TransportError",
      });
    });
  });

  const braidWalletConfig = () =>
    braidDetailsToWalletConfig(
      (<unknown>TEST_FIXTURES.braids[0]) as BraidDetails
    );

  describe("LedgerRegisterWalletPolicy", () => {
    function interactionBuilder(
      policyHmac?: string,
      verify?: boolean,
      walletConfig = braidWalletConfig()
    ) {
      return new LedgerRegisterWalletPolicy({
        ...walletConfig,
        policyHmac,
        verify,
      });
    }

    itHasAppMessages(interactionBuilder);

    it("returns an existing policyHmac without touching the device", async () => {
      const interaction = interactionBuilder("deadbeef", false);
      expect(await interaction.run()).toEqual("deadbeef");
      expect(mockedOpenLedgerSession).not.toHaveBeenCalled();
    });

    it("registers the wallet policy on the device", async () => {
      session.registerWallet.mockResolvedValue("deadbeef");
      const interaction = interactionBuilder();
      const result = await interaction.run();
      expect(session.ensureBitcoinApp).toHaveBeenCalledWith(
        interaction.network
      );
      expect(session.registerWallet).toHaveBeenCalledWith(
        interaction.walletPolicy.toLedgerPolicy()
      );
      expect(result).toEqual("deadbeef");
      expect(interaction.POLICY_HMAC).toEqual("deadbeef");
      expectOneSession();
    });

    it("verifies against a registration mismatch", async () => {
      console.error = vi.fn();
      session.registerWallet.mockResolvedValue("deadbeef");
      const result = await interactionBuilder("beef", true).run();
      // returns the correct registration value but console errors
      // that there was a mismatch
      expect(console.error).toHaveBeenCalled();
      expect(result).toEqual("deadbeef");
    });

    it("exposes the root fingerprint", async () => {
      expect(await interactionBuilder().getXfp()).toEqual("f57ec65d");
      expectOneSession();
    });
  });

  describe("LedgerConfirmMultisigAddress", () => {
    const multisig = TEST_FIXTURES.multisigs[0];

    function interactionBuilder(
      policyHmac?: string,
      bip32Path = multisig.bip32Path
    ) {
      return new LedgerConfirmMultisigAddress({
        policyHmac,
        expected: multisig.address,
        bip32Path,
        ...braidDetailsToWalletConfig(
          (<unknown>multisig.braidDetails) as BraidDetails
        ),
      });
    }

    itHasAppMessages(interactionBuilder);

    it("registers the policy if needed, then shows the address, in one session", async () => {
      session.registerWallet.mockResolvedValue("deadbeef");
      session.getWalletAddress.mockResolvedValue("payme");
      const interaction = interactionBuilder();
      const address = await interaction.run();
      expect(session.registerWallet).toHaveBeenCalled();
      expect(session.getWalletAddress).toHaveBeenCalledWith(
        interaction.walletPolicy.toLedgerPolicy(),
        "deadbeef",
        0,
        { change: false, checkOnDevice: true }
      );
      expect(address).toEqual("payme");
      expectOneSession();
    });

    it("uses an existing registration", async () => {
      session.getWalletAddress.mockResolvedValue("payme");
      await interactionBuilder(multisig.policyHmac).run();
      expect(session.registerWallet).not.toHaveBeenCalled();
      expect(session.getWalletAddress.mock.calls[0][1]).toEqual(
        multisig.policyHmac
      );
    });

    it("derives change and address index from the path", () => {
      const interaction = interactionBuilder(
        multisig.policyHmac,
        "m/45'/1'/100'/1/5"
      );
      expect(interaction.braidIndex).toEqual(1);
      expect(interaction.addressIndex).toEqual(5);
      expect(interaction.bip32Path).toEqual("m/45'/1'/100'/1/5");
    });

    it("requests the change address for braid 1", async () => {
      session.getWalletAddress.mockResolvedValue("payme");
      await interactionBuilder(multisig.policyHmac, "m/45'/1'/100'/1/5").run();
      expect(session.getWalletAddress.mock.calls[0].slice(2)).toEqual([
        5,
        { change: true, checkOnDevice: true },
      ]);
    });

    it("rejects paths that aren't on a braid", () => {
      expect(() =>
        interactionBuilder(multisig.policyHmac, "m/45'/1'/100'/2/5")
      ).toThrow(/Invalid braid index/);
    });
  });

  describe("LedgerV2SignMultisigTransaction", () => {
    TEST_FIXTURES.transactions.forEach((fixture) => {
      describe(`for a transaction which ${fixture.description}`, () => {
        function interactionBuilder(
          policyHmac: string | undefined = fixture.policyHmac,
          returnSignatureArray = true,
          progressCallback?: () => void
        ) {
          return new LedgerV2SignMultisigTransaction({
            ...braidDetailsToWalletConfig(fixture.braidDetails),
            policyHmac,
            psbt: fixture.psbt,
            progressCallback,
            returnSignatureArray,
          });
        }

        // the fixture's signatures, one per input, in input order
        const signatures: LedgerSignatures[] = fixture.signature.map(
          (signature, inputIndex) => ({
            inputIndex,
            pubkey: Buffer.from(fixture.publicKeys[inputIndex], "hex"),
            signature: Buffer.from(signature, "hex"),
          })
        );

        itHasAppMessages(interactionBuilder);

        it("has a message about delays during signing", () => {
          const interaction = interactionBuilder();
          const message = interaction.messageFor({
            state: ACTIVE,
            level: WARNING,
            code: "ledger.sign.delay",
          });
          expect(message).not.toBe(null);
          expect(message?.preProcessingTime).toEqual(
            interaction.preProcessingTime()
          );
          expect(message?.postProcessingTime).toEqual(
            interaction.postProcessingTime()
          );
        });

        it("has a message about approving the transaction", () => {
          const message = interactionBuilder().messageFor({
            state: ACTIVE,
            level: INFO,
            version: ">=2.1.0",
            code: "ledger.sign",
          });
          expect(message).not.toBe(null);
          expect(message?.messages?.length).toEqual(4);
        });

        it("checks signatures include proper SIGHASH byte", () => {
          // Signature format:
          //   first byte signifies DER encoding           (0x30)
          //   second byte is length of signature in bytes (0x03)
          // The string length is however long the signature is minus these two starting bytes
          // plain signature without SIGHASH (foobar is 3 bytes, string length = 6, which is 3 bytes)
          expect(interactionBuilder().parseSignature(["3003foobar"])).toEqual([
            "3003foobar01",
          ]);
          // signature actually ends in 0x01 (foob01 is 3 bytes, string length = 6, which is 3 bytes)
          expect(interactionBuilder().parseSignature(["3003foob01"])).toEqual([
            "3003foob0101",
          ]);
          // signature with sighash already included (foobar is 3 bytes, string length = 8, which is 4 bytes) ...
          // we expect this to chop off the 01 and add it back
          expect(interactionBuilder().parseSignature(["3003foobar01"])).toEqual(
            ["3003foobar01"]
          );
        });

        it("signs the PSBT (as v2) with the registered policy", async () => {
          session.signPsbt.mockResolvedValue(signatures);
          const progressCallback = vi.fn();
          const interaction = interactionBuilder(
            fixture.policyHmac,
            true,
            progressCallback
          );
          const sigs = await interaction.run();

          expect(sigs).toStrictEqual(fixture.signature);
          expect(session.ensureBitcoinApp).toHaveBeenCalledWith(
            fixture.network
          );
          expect(session.registerWallet).not.toHaveBeenCalled();
          const [policy, hmac, psbt] = session.signPsbt.mock.calls[0];
          expect(policy).toEqual(interaction.walletPolicy.toLedgerPolicy());
          expect(hmac).toEqual(fixture.policyHmac);
          expect(getPsbtVersionNumber(psbt)).toBe(2);
          expect(progressCallback).toHaveBeenCalledTimes(signatures.length);
          expectOneSession();
        });

        it("adds the signatures to the PSBT", async () => {
          session.signPsbt.mockResolvedValue(signatures);
          const signedPsbt = await interactionBuilder(
            fixture.policyHmac,
            false
          ).run();
          const parsed = Psbt.fromBase64(signedPsbt as string);
          parsed.data.inputs.forEach((input, index) => {
            expect(input.partialSig?.[0].pubkey.toString("hex")).toEqual(
              fixture.publicKeys[index]
            );
            expect(input.partialSig?.[0].signature.toString("hex")).toEqual(
              fixture.signature[index]
            );
          });
        });
      });
    });

    const fixture = TEST_FIXTURES.transactions[0];

    it("registers the wallet first when there is no HMAC, in the same session", async () => {
      session.registerWallet.mockResolvedValue(fixture.policyHmac);
      session.signPsbt.mockResolvedValue([]);
      const interaction = new LedgerV2SignMultisigTransaction({
        ...braidDetailsToWalletConfig(fixture.braidDetails),
        psbt: fixture.psbt,
        returnSignatureArray: true,
      });
      await interaction.run();
      expect(session.registerWallet).toHaveBeenCalled();
      expect(session.signPsbt.mock.calls[0][1]).toEqual(fixture.policyHmac);
      expectOneSession();
    });
  });

  describe("factories", () => {
    const fixture = TEST_FIXTURES.transactions[0];
    const walletConfig = braidDetailsToWalletConfig(fixture.braidDetails);

    it("ExportPublicKey passes the network to Ledger", () => {
      const interaction = ExportPublicKey({
        keystore: LEDGER,
        network: Network.TESTNET,
        bip32Path: "m/45'/1'/0'/0/0",
        includeXFP: false,
      });
      expect(interaction).toBeInstanceOf(LedgerExportPublicKey);
      expect((interaction as LedgerExportPublicKey).network).toEqual(
        Network.TESTNET
      );
    });

    it.each([LEDGER, LEDGER_V2] as const)(
      "SignMultisigTransaction(%s) returns the v2 signing interaction",
      (keystore) => {
        const interaction = SignMultisigTransaction({
          keystore,
          network: fixture.network,
          psbt: fixture.psbt,
          keyDetails: { xfp: "f57ec65d", path: "m/45'/1'/100'" },
          walletConfig,
          policyHmac: fixture.policyHmac,
        });
        expect(interaction).toBeInstanceOf(LedgerV2SignMultisigTransaction);
      }
    );

    it("SignMultisigTransaction(LEDGER) is unsupported without xpubs", () => {
      const interaction = SignMultisigTransaction({
        keystore: LEDGER,
        network: fixture.network,
        psbt: fixture.psbt,
        keyDetails: { xfp: "f57ec65d", path: "m/45'/1'/100'" },
        walletConfig: null as any,
      });
      expect(interaction.isSupported()).toBe(false);
    });

    it("ConfirmMultisigAddress uses the walletConfig without parsing braidDetails", () => {
      const multisig = TEST_FIXTURES.multisigs[0];
      const interaction = ConfirmMultisigAddress({
        keystore: LEDGER,
        network: multisig.network,
        bip32Path: multisig.bip32Path,
        multisig: { address: multisig.address },
        walletConfig: braidDetailsToWalletConfig(
          (<unknown>multisig.braidDetails) as BraidDetails
        ),
        policyHmac: multisig.policyHmac,
      } as any);
      expect(interaction).toBeInstanceOf(LedgerConfirmMultisigAddress);
    });

    it("RegisterWalletPolicy accepts LEDGER_V2", () => {
      const interaction = RegisterWalletPolicy({
        keystore: LEDGER_V2,
        verify: false,
        ...walletConfig,
      });
      expect(interaction).toBeInstanceOf(LedgerRegisterWalletPolicy);
    });
  });
});
