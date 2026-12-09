import {
  QueryClient,
  useQuery,
  useQueries,
  useQueryClient,
} from "@tanstack/react-query";
import { BlockchainClient, TransactionDetails } from "@caravan/clients";
import { Slice } from "selectors/wallet";
import { useGetClient } from "hooks/client";
import { bitcoinsToSatoshis } from "@caravan/bitcoin";
import { Transaction } from "bitcoinjs-lib";
import { Buffer } from "buffer";

// Centralized query key factory for all transaction-related queries
export const transactionKeys = {
  all: ["transactions"] as const,
  tx: (txid: string) => [...transactionKeys.all, txid] as const,
  txWithHex: (txid: string) =>
    [...transactionKeys.all, txid, "withHex"] as const,
  coins: (txid: string) => [...transactionKeys.all, txid, "coins"] as const,
  flow: (txid: string) => [...transactionKeys.all, txid, "flow"] as const,
  confirmedHistory: () => [...transactionKeys.all, "confirmed"] as const,
  pendingHistory: () => [...transactionKeys.all, "unconfirmed"] as const,
};

// Service function for fetching transaction details
const fetchTransactionDetails = async (
  txid: string,
  client: BlockchainClient,
): Promise<TransactionDetails> => {
  if (!client) {
    throw new Error("No blockchain client available");
  }
  return await client.getTransaction(txid);
};

// Basic hook for fetching single transaction details
export const useFetchTransactionDetails = (txid: string) => {
  const blockchainClient = useGetClient();
  return useQuery({
    queryKey: transactionKeys.tx(txid),
    queryFn: () => fetchTransactionDetails(txid, blockchainClient),
    enabled: !!blockchainClient && !!txid,
  });
};

// Hook for fetching transactions with their hex data
export const useTransactionsWithHex = (txids: string[]) => {
  const blockchainClient = useGetClient();
  return useQueries({
    queries: txids.map((txid) => ({
      queryKey: transactionKeys.txWithHex(txid),
      queryFn: async () => {
        const [transaction, transactionHex] = await Promise.all([
          blockchainClient.getTransaction(txid),
          blockchainClient.getTransactionHex(txid),
        ]);

        return { txid, transaction, transactionHex };
      },
      enabled: !!txid,
    })),
  });
};

export interface Coin {
  prevTxId: string;
  vout: number;
  address: string;
  value: string;
  prevTxHex: string;
  slice?: Slice;
}

/** Fetch the previous-output amounts needed to verify SegWit signatures. */
export const fetchTransactionInputAmountsSats = async (
  transactionHex: string,
  client: BlockchainClient,
): Promise<Array<number | null>> => {
  const transaction = Transaction.fromHex(transactionHex);

  return Promise.all(
    transaction.ins.map(async (input) => {
      // P2WPKH and key-path Taproot witnesses cannot contain multisig scripts.
      if (input.witness.length < 3) return null;

      const previousTxId = Buffer.from(input.hash).reverse().toString("hex");
      const previousTransaction = await client.getTransaction(previousTxId);
      const previousOutput = previousTransaction.vout[input.index];
      if (!previousOutput) {
        throw new Error(
          `Could not find output ${input.index} of ${previousTxId}.`,
        );
      }

      return Number(bitcoinsToSatoshis(previousOutput.value).toString());
    }),
  );
};

// Service function for fetching transaction coins (spendable outputs from prev txs)
export const fetchTransactionCoins = async (
  txid: string,
  client: BlockchainClient,
): Promise<Map<string, Coin>> => {
  const transaction = await client.getTransaction(txid);
  const coins = new Map<string, Coin>();

  for (const input of transaction.vin) {
    const { txid, vout } = input;

    // Skip if we don't have valid identifiers
    if (!txid || vout === undefined) continue;
    const coinId = `${txid}:${vout}`;

    const [prevTxHex, prevTx] = await Promise.all([
      client.getTransactionHex(txid),
      client.getTransaction(txid),
    ]);

    if (!prevTx || !prevTxHex) {
      throw new Error(
        `Failed to fetch prev tx info for input ${coinId}. Are you sure the transaction was sent from this wallet?`,
      );
    }

    const coinAddress = prevTx.vout[vout].scriptPubkeyAddress;
    const coinValue = bitcoinsToSatoshis(prevTx.vout[vout].value.toString());

    if (!coinAddress) {
      throw new Error(`Failed to fetch coin address for input ${coinId}.`);
    }

    coins.set(coinAddress, {
      prevTxId: txid,
      vout,
      address: coinAddress,
      value: coinValue,
      prevTxHex,
    });
  }
  return coins;
};

/** The output an input spends, or `null` when it could not be looked up. */
export type Prevout = { valueSats: number; address?: string } | null;

export interface TransactionFlowSource {
  transaction: TransactionDetails;
  /** Aligned with `transaction.vin`. */
  prevouts: Prevout[];
}

const TRANSACTION_CACHE_TIME = 5 * 60 * 1000;
const PREVOUT_LOOKUP_CONCURRENCY = 4;

const mapWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return results;
};

/**
 * Fetch a transaction and the previous outputs its inputs spend, which is
 * what's needed to show where its value came from.
 *
 * Lookups go through the shared `transactionKeys.tx` cache so transactions
 * already fetched elsewhere aren't requested again. A lookup that fails (for
 * example a private node without `txindex` asked about someone else's coin)
 * yields `null` for that input instead of failing the whole request.
 */
export const fetchTransactionFlowSource = async (
  txid: string,
  client: BlockchainClient,
  queryClient: QueryClient,
): Promise<TransactionFlowSource> => {
  const getTransaction = (id: string) =>
    queryClient.fetchQuery({
      queryKey: transactionKeys.tx(id),
      queryFn: () => fetchTransactionDetails(id, client),
      staleTime: TRANSACTION_CACHE_TIME,
    });

  const transaction = await getTransaction(txid);
  const prevouts = await mapWithConcurrency(
    transaction.vin,
    PREVOUT_LOOKUP_CONCURRENCY,
    async (input): Promise<Prevout> => {
      try {
        const output = (await getTransaction(input.txid)).vout[input.vout];
        if (!output) return null;
        return {
          valueSats: Number(bitcoinsToSatoshis(String(output.value))),
          address: output.scriptPubkeyAddress,
        };
      } catch {
        return null;
      }
    },
  );

  return { transaction, prevouts };
};

/** Load what the transaction flow diagram needs for a broadcast transaction. */
export const useTransactionFlowSource = (txid: string) => {
  const blockchainClient = useGetClient();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: transactionKeys.flow(txid),
    queryFn: () =>
      fetchTransactionFlowSource(txid, blockchainClient, queryClient),
    enabled: !!blockchainClient && !!txid,
    staleTime: TRANSACTION_CACHE_TIME,
  });
};
