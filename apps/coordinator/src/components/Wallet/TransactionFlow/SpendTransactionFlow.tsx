import React, { useMemo } from "react";
import { useSelector } from "react-redux";

import { getChangeAddresses, getWalletAddresses } from "selectors/wallet";
import TransactionFlowDiagram from "./TransactionFlowDiagram";
import { DraftInput, DraftOutput, flowFromDraft } from "./model";

interface SpendTransactionState {
  inputs: DraftInput[];
  outputs: DraftOutput[];
  fee: string;
  feeRate: string;
  changeAddress: string;
}

/** The flow diagram for the transaction being built in the spend flow. */
const SpendTransactionFlow: React.FC<{ title?: string }> = ({ title }) => {
  const { inputs, outputs, fee, feeRate, changeAddress } = useSelector(
    (state: any) => state.spend.transaction as SpendTransactionState,
  );
  const walletAddresses = useSelector(getWalletAddresses);
  const changeAddresses = useSelector(getChangeAddresses);

  const flow = useMemo(
    () =>
      flowFromDraft({
        inputs,
        outputs,
        feeBtc: fee,
        changeAddress,
        walletAddresses,
        changeAddresses,
      }),
    [inputs, outputs, fee, changeAddress, walletAddresses, changeAddresses],
  );

  if (inputs.length === 0) return null;

  return <TransactionFlowDiagram flow={flow} feeRate={feeRate} title={title} />;
};

export default SpendTransactionFlow;
