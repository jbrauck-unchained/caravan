import React, { useMemo } from "react";
import { useSelector } from "react-redux";
import { Alert, Box, CircularProgress } from "@mui/material";

import { useTransactionFlowSource } from "clients/transactions";
import { getChangeAddresses, getWalletAddresses } from "selectors/wallet";
import TransactionFlowDiagram from "./TransactionFlowDiagram";
import { flowFromTransaction } from "./model";

/**
 * The flow diagram for a broadcast transaction. Mount it only when it's
 * shown: it fetches the transaction and the coins it spends.
 */
const HistoryTransactionFlow: React.FC<{ txid: string }> = ({ txid }) => {
  const { data, isInitialLoading, isError } = useTransactionFlowSource(txid);
  const walletAddresses = useSelector(getWalletAddresses);
  const changeAddresses = useSelector(getChangeAddresses);

  const flow = useMemo(
    () =>
      data &&
      flowFromTransaction({
        tx: data.transaction,
        prevouts: data.prevouts,
        walletAddresses,
        changeAddresses,
      }),
    [data, walletAddresses, changeAddresses],
  );

  if (isInitialLoading) {
    return (
      <Box sx={{ display: "flex", justifyContent: "center", py: 4 }}>
        <CircularProgress size={28} />
      </Box>
    );
  }

  if (isError || !flow || !data) {
    return (
      <Alert severity="warning">
        Couldn&apos;t load this transaction&apos;s inputs and outputs.
      </Alert>
    );
  }

  const { vsize } = data.transaction;
  const feeRate =
    flow.feeSats !== null && vsize
      ? (flow.feeSats / vsize).toFixed(1)
      : undefined;

  return <TransactionFlowDiagram flow={flow} feeRate={feeRate} />;
};

export default HistoryTransactionFlow;
