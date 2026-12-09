import BigNumber from "bignumber.js";
import type { Prevout } from "clients/transactions";

export type { Prevout };

/**
 * How an input or output relates to the wallet being viewed.
 *
 * - `wallet`: an input spent from, or an output paid to, this wallet
 * - `change`: an output paid to one of this wallet's change addresses
 * - `external`: someone else's coin or address
 * - `unknown`: an input whose previous output could not be looked up
 * - `fee`: the miner fee, shown as a pseudo-output
 */
export type FlowRole = "wallet" | "change" | "external" | "unknown" | "fee";

export interface FlowEntry {
  /** Stable key for rendering. */
  id: string;
  role: FlowRole;
  address?: string;
  /** `txid:vout` of the coin being spent (inputs only). */
  outpoint?: string;
  /** Value in satoshis, or `null` when it could not be determined. */
  valueSats: number | null;
}

/**
 * A transaction reduced to what the flow diagram shows: where value came
 * from, where it went, and what the miners kept.
 */
export interface TransactionFlow {
  inputs: FlowEntry[];
  /** Outputs in transaction order. The fee is kept separately. */
  outputs: FlowEntry[];
  feeSats: number | null;
}

export interface AddressBook {
  walletAddresses: readonly string[];
  changeAddresses: readonly string[];
}

const btcToSats = (btc: string | number | undefined | null): number => {
  const value = new BigNumber(btc ?? 0);
  return value.isFinite()
    ? value.shiftedBy(8).integerValue(BigNumber.ROUND_DOWN).toNumber()
    : 0;
};

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

const classifyAddress = (
  address: string | undefined,
  book: AddressBook,
): "wallet" | "change" | "external" => {
  if (!address) return "external";
  if (book.changeAddresses.includes(address)) return "change";
  if (book.walletAddresses.includes(address)) return "wallet";
  return "external";
};

// ---------------------------------------------------------------------------
// Draft transactions (the spend flow)
// ---------------------------------------------------------------------------

export interface DraftInput {
  txid: string;
  index: number;
  amountSats: string | number | BigNumber;
  multisig?: { address?: string };
}

export interface DraftOutput {
  address: string;
  /** Amount in BTC, as stored in the spend reducer. */
  amount: string | number;
}

/**
 * Build a flow from the transaction being assembled in the spend reducer.
 * Every input belongs to the wallet; outputs are classified against the
 * wallet's addresses so self-transfers and change show up as such.
 */
export function flowFromDraft({
  inputs,
  outputs,
  feeBtc,
  changeAddress,
  walletAddresses,
  changeAddresses,
}: {
  inputs: DraftInput[];
  outputs: DraftOutput[];
  feeBtc?: string | number;
  changeAddress?: string;
} & AddressBook): TransactionFlow {
  const book = {
    walletAddresses,
    changeAddresses: changeAddress
      ? [...changeAddresses, changeAddress]
      : changeAddresses,
  };

  return {
    inputs: inputs.map((input) => {
      const outpoint = `${input.txid}:${input.index}`;
      return {
        id: `in-${outpoint}`,
        role: "wallet",
        address: input.multisig?.address,
        outpoint,
        valueSats: new BigNumber(input.amountSats.toString()).toNumber(),
      };
    }),
    outputs: outputs.map((output, index) => ({
      id: `out-${index}`,
      role: classifyAddress(output.address, book),
      address: output.address,
      valueSats: btcToSats(output.amount),
    })),
    feeSats: feeBtc === undefined || feeBtc === "" ? null : btcToSats(feeBtc),
  };
}

// ---------------------------------------------------------------------------
// Broadcast transactions (history)
// ---------------------------------------------------------------------------

/** The subset of `@caravan/clients` `TransactionDetails` the flow needs. */
export interface FlowSourceTransaction {
  vin: Array<{ txid: string; vout: number }>;
  /** Output values are in BTC, as normalized by `@caravan/clients`. */
  vout: Array<{ value: string | number; scriptPubkeyAddress?: string }>;
  /** Fee in satoshis, when the client reports one. */
  fee?: number | null;
}

/**
 * Build a flow from a broadcast transaction and the previous outputs its
 * inputs spend. `prevouts` is aligned with `tx.vin`.
 *
 * The fee is derived from the prevouts when all of them are known, which is
 * exact for every client. Otherwise the client-reported fee is used.
 */
export function flowFromTransaction({
  tx,
  prevouts,
  walletAddresses,
  changeAddresses,
}: {
  tx: FlowSourceTransaction;
  prevouts: Prevout[];
} & AddressBook): TransactionFlow {
  const book = { walletAddresses, changeAddresses };

  const inputs: FlowEntry[] = tx.vin.map((input, index) => {
    const prevout = prevouts[index] ?? null;
    const outpoint = `${input.txid}:${input.vout}`;
    let role: FlowRole = "unknown";
    if (prevout) {
      // Spending from a change address is still spending from the wallet.
      role =
        classifyAddress(prevout.address, book) === "external"
          ? "external"
          : "wallet";
    }
    return {
      id: `in-${index}`,
      role,
      address: prevout?.address,
      outpoint,
      valueSats: prevout?.valueSats ?? null,
    };
  });

  const outputs: FlowEntry[] = tx.vout.map((output, index) => ({
    id: `out-${index}`,
    role: classifyAddress(output.scriptPubkeyAddress, book),
    address: output.scriptPubkeyAddress,
    valueSats: btcToSats(output.value),
  }));

  const allInputsKnown = inputs.every((input) => input.valueSats !== null);
  const derivedFee = allInputsKnown
    ? sum(inputs.map((input) => input.valueSats as number)) -
      sum(outputs.map((output) => output.valueSats as number))
    : -1;
  let feeSats: number | null = null;
  if (inputs.length > 0 && derivedFee >= 0) {
    feeSats = derivedFee;
  } else if (tx.fee) {
    feeSats = tx.fee;
  }

  return { inputs, outputs, feeSats };
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export interface FlowSummary {
  /** Sum of input values, or `null` if it can't be determined. */
  totalInSats: number | null;
  /** Value paid to addresses outside the wallet. */
  externalSats: number;
  /** Value paid back to the wallet, including change. */
  toWalletSats: number;
  feeSats: number | null;
  /** True when this wallet paid for the transaction. */
  isWalletFunded: boolean;
}

export function summarizeFlow(flow: TransactionFlow): FlowSummary {
  const knownInputs = flow.inputs.filter((input) => input.valueSats !== null);
  const outputsTotal = sum(flow.outputs.map((o) => o.valueSats ?? 0));

  let totalInSats: number | null = null;
  if (knownInputs.length === flow.inputs.length) {
    totalInSats = sum(knownInputs.map((input) => input.valueSats as number));
  } else if (flow.feeSats !== null) {
    totalInSats = outputsTotal + flow.feeSats;
  }

  return {
    totalInSats,
    externalSats: sum(
      flow.outputs
        .filter((o) => o.role === "external")
        .map((o) => o.valueSats ?? 0),
    ),
    toWalletSats: sum(
      flow.outputs
        .filter((o) => o.role === "wallet" || o.role === "change")
        .map((o) => o.valueSats ?? 0),
    ),
    feeSats: flow.feeSats,
    isWalletFunded: flow.inputs.some((input) => input.role === "wallet"),
  };
}

/** Format satoshis as a fixed 8-decimal BTC string. */
export const formatBtc = (sats: number | null): string =>
  sats === null
    ? "Unknown"
    : `${new BigNumber(sats).shiftedBy(-8).toFixed(8)} BTC`;

/** Shorten an address or outpoint for display, keeping both ends. */
export const shorten = (value: string, head = 8, tail = 6): string =>
  value.length <= head + tail + 1
    ? value
    : `${value.slice(0, head)}…${value.slice(-tail)}`;
