import { describe, it, expect } from "vitest";
import BigNumber from "bignumber.js";
import {
  flowFromDraft,
  flowFromTransaction,
  formatBtc,
  shorten,
  summarizeFlow,
} from "./model";

const WALLET = "bc1qwallet";
const CHANGE = "bc1qchange";
const OTHER = "bc1qother";
const book = { walletAddresses: [WALLET, CHANGE], changeAddresses: [CHANGE] };

describe("flowFromDraft", () => {
  const draft = {
    inputs: [
      {
        txid: "aa",
        index: 0,
        amountSats: new BigNumber(60_000),
        multisig: { address: WALLET },
      },
      { txid: "bb", index: 1, amountSats: "40000" },
    ],
    outputs: [
      { address: OTHER, amount: "0.0007" },
      { address: "bc1qnewchange", amount: "0.00029" },
    ],
    feeBtc: "0.00001",
    changeAddress: "bc1qnewchange",
    ...book,
  };

  it("marks every input as the wallet's and keeps sats exact", () => {
    const flow = flowFromDraft(draft);
    expect(flow.inputs).toEqual([
      {
        id: "in-aa:0",
        role: "wallet",
        address: WALLET,
        outpoint: "aa:0",
        valueSats: 60_000,
      },
      {
        id: "in-bb:1",
        role: "wallet",
        address: undefined,
        outpoint: "bb:1",
        valueSats: 40_000,
      },
    ]);
  });

  it("treats the spend's change address as change", () => {
    const flow = flowFromDraft(draft);
    expect(flow.outputs.map((o) => [o.role, o.valueSats])).toEqual([
      ["external", 70_000],
      ["change", 29_000],
    ]);
    expect(flow.feeSats).toBe(1_000);
  });

  it("recognizes a payment to one of the wallet's own deposit addresses", () => {
    const flow = flowFromDraft({
      ...draft,
      outputs: [{ address: WALLET, amount: "0.00099" }],
      changeAddress: "",
    });
    expect(flow.outputs[0].role).toBe("wallet");
  });

  it("leaves the fee unknown when none is set", () => {
    expect(flowFromDraft({ ...draft, feeBtc: "" }).feeSats).toBeNull();
  });
});

describe("flowFromTransaction", () => {
  const tx = {
    vin: [
      { txid: "aa", vout: 0 },
      { txid: "bb", vout: 3 },
    ],
    // Public clients report BTC as strings, private clients as numbers.
    vout: [
      { value: "0.0007", scriptPubkeyAddress: OTHER },
      { value: 0.00029, scriptPubkeyAddress: CHANGE },
      { value: 0, scriptPubkeyAddress: undefined },
    ],
    fee: 1_500,
  };

  it("classifies inputs by the address of the coin they spend", () => {
    const flow = flowFromTransaction({
      tx,
      prevouts: [
        { valueSats: 60_000, address: CHANGE },
        { valueSats: 40_000, address: OTHER },
      ],
      ...book,
    });
    expect(flow.inputs.map((i) => [i.role, i.outpoint, i.valueSats])).toEqual([
      ["wallet", "aa:0", 60_000],
      ["external", "bb:3", 40_000],
    ]);
    expect(flow.outputs.map((o) => [o.role, o.valueSats])).toEqual([
      ["external", 70_000],
      ["change", 29_000],
      ["external", 0],
    ]);
  });

  it("derives the fee from the prevouts when all are known", () => {
    const flow = flowFromTransaction({
      tx,
      prevouts: [
        { valueSats: 60_000, address: WALLET },
        { valueSats: 40_000, address: WALLET },
      ],
      ...book,
    });
    // 100,000 in − 99,000 out; the client-reported fee is ignored.
    expect(flow.feeSats).toBe(1_000);
  });

  it("falls back to the client fee when a prevout is missing", () => {
    const flow = flowFromTransaction({
      tx,
      prevouts: [{ valueSats: 60_000, address: WALLET }, null],
      ...book,
    });
    expect(flow.inputs[1]).toMatchObject({ role: "unknown", valueSats: null });
    expect(flow.feeSats).toBe(1_500);
  });

  it("does not trust a negative derived fee", () => {
    const flow = flowFromTransaction({
      tx: { ...tx, fee: undefined },
      prevouts: [
        { valueSats: 1, address: WALLET },
        { valueSats: 1, address: WALLET },
      ],
      ...book,
    });
    expect(flow.feeSats).toBeNull();
  });
});

describe("summarizeFlow", () => {
  it("splits outputs into sent, returned and fee for a spend", () => {
    const summary = summarizeFlow({
      inputs: [{ id: "i", role: "wallet", valueSats: 100_000 }],
      outputs: [
        { id: "a", role: "external", valueSats: 70_000 },
        { id: "b", role: "change", valueSats: 29_000 },
      ],
      feeSats: 1_000,
    });
    expect(summary).toEqual({
      totalInSats: 100_000,
      externalSats: 70_000,
      toWalletSats: 29_000,
      feeSats: 1_000,
      isWalletFunded: true,
    });
  });

  it("reconstructs the input total from outputs and fee", () => {
    const summary = summarizeFlow({
      inputs: [{ id: "i", role: "unknown", valueSats: null }],
      outputs: [{ id: "a", role: "wallet", valueSats: 50_000 }],
      feeSats: 500,
    });
    expect(summary.totalInSats).toBe(50_500);
    expect(summary.isWalletFunded).toBe(false);
  });

  it("reports an unknown total when neither inputs nor fee are known", () => {
    const summary = summarizeFlow({
      inputs: [{ id: "i", role: "unknown", valueSats: null }],
      outputs: [{ id: "a", role: "wallet", valueSats: 50_000 }],
      feeSats: null,
    });
    expect(summary.totalInSats).toBeNull();
  });
});

describe("formatting", () => {
  it("formats sats as 8-decimal BTC", () => {
    expect(formatBtc(1)).toBe("0.00000001 BTC");
    expect(formatBtc(2_100_000_000_000_000)).toBe("21000000.00000000 BTC");
    expect(formatBtc(null)).toBe("Unknown");
  });

  it("shortens long values and leaves short ones alone", () => {
    expect(shorten("bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh")).toBe(
      "bc1qxy2k…hx0wlh",
    );
    expect(shorten("short")).toBe("short");
  });
});
