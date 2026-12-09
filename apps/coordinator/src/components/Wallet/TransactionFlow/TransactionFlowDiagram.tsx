import React, { useMemo, useState } from "react";
import { Box, Chip, Paper, Tooltip, Typography, useTheme } from "@mui/material";
import type { Theme } from "@mui/material";

import { DIMENSIONS, FlowNode, layoutFlow } from "./layout";
import {
  FlowRole,
  TransactionFlow,
  formatBtc,
  shorten,
  summarizeFlow,
} from "./model";

interface TransactionFlowDiagramProps {
  flow: TransactionFlow;
  /** Fee rate in sat/vB, shown with the fee when known. */
  feeRate?: number | string;
  title?: string;
  /** Entries shown per side before the rest fold into "+N more". */
  maxVisible?: number;
}

const roleColor = (theme: Theme, role: FlowRole): string =>
  ({
    wallet: theme.palette.primary.main,
    change: theme.palette.primary.light,
    external: theme.palette.warning.main,
    unknown: theme.palette.grey[400],
    fee: theme.palette.grey[600],
  })[role];

const roleLabel = (
  role: FlowRole,
  side: FlowNode["side"],
  walletFunded: boolean,
): string => {
  switch (role) {
    case "wallet":
      if (side === "input") return "This wallet";
      return walletFunded ? "Back to this wallet" : "Received";
    case "change":
      return "Change";
    case "external":
      if (side === "input") return "External";
      return walletFunded ? "Recipient" : "External";
    case "fee":
      return "Network fee";
    default:
      return side === "input" ? "Unknown input" : "Mixed";
  }
};

const nodeTitle = (node: FlowNode, walletFunded: boolean) =>
  node.hiddenCount
    ? `+${node.hiddenCount} more ${node.side === "input" ? "inputs" : "outputs"}`
    : roleLabel(node.role, node.side, walletFunded);

const nodeDetail = (node: FlowNode, feeRate?: number | string) => {
  if (node.hiddenCount) return "Show all";
  if (node.role === "fee") return feeRate ? `${feeRate} sat/vB` : "To miners";
  const { address, outpoint } = node.entry ?? {};
  if (address) return shorten(address);
  if (outpoint) return shorten(outpoint, 8, 8);
  return "No address";
};

const NodeTooltip: React.FC<{
  node: FlowNode;
  walletFunded: boolean;
  feeRate?: number | string;
}> = ({ node, walletFunded, feeRate }) => {
  const { address, outpoint } = node.entry ?? {};
  return (
    <Box sx={{ p: 0.5 }}>
      <Typography variant="subtitle2">
        {nodeTitle(node, walletFunded)}
      </Typography>
      {address && (
        <Typography
          variant="caption"
          component="div"
          sx={{ fontFamily: "monospace", wordBreak: "break-all" }}
        >
          {address}
        </Typography>
      )}
      {outpoint && (
        <Typography
          variant="caption"
          component="div"
          sx={{ fontFamily: "monospace", wordBreak: "break-all", opacity: 0.8 }}
        >
          Spends {outpoint}
        </Typography>
      )}
      <Typography variant="body2" sx={{ mt: 0.5, fontWeight: 600 }}>
        {formatBtc(node.valueSats)}
        {node.valueSats !== null &&
          ` (${node.valueSats.toLocaleString()} sats)`}
      </Typography>
      {node.role === "fee" && feeRate && (
        <Typography variant="caption">{feeRate} sat/vB</Typography>
      )}
      {node.hiddenCount && (
        <Typography variant="caption">Click to show each one.</Typography>
      )}
    </Box>
  );
};

const SummaryItem: React.FC<{
  label: string;
  value: string;
  caption?: string;
}> = ({ label, value, caption }) => (
  <Box sx={{ minWidth: 140 }}>
    <Typography variant="caption" color="text.secondary">
      {label}
    </Typography>
    <Typography variant="body2" sx={{ fontWeight: 600 }}>
      {value}
    </Typography>
    {caption && (
      <Typography variant="caption" color="text.secondary">
        {caption}
      </Typography>
    )}
  </Box>
);

/**
 * Shows where a transaction's value comes from and where it goes. Band
 * thickness grows with value, so the payment, the change and the fee can be
 * compared at a glance. Hover or focus an entry for its full details.
 */
const TransactionFlowDiagram: React.FC<TransactionFlowDiagramProps> = ({
  flow,
  feeRate,
  title = "Transaction flow",
  maxVisible = 6,
}) => {
  const theme = useTheme();
  const [expandInputs, setExpandInputs] = useState(false);
  const [expandOutputs, setExpandOutputs] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);

  const layout = useMemo(
    () => layoutFlow(flow, { maxVisible, expandInputs, expandOutputs }),
    [flow, maxVisible, expandInputs, expandOutputs],
  );
  const summary = useMemo(() => summarizeFlow(flow), [flow]);
  const walletFunded = summary.isWalletFunded;
  const unknownInputs = flow.inputs.filter((i) => i.valueSats === null).length;

  const expand = (node: FlowNode) =>
    node.side === "input" ? setExpandInputs(true) : setExpandOutputs(true);

  const fontFamily = theme.typography.fontFamily;
  const labelGap = 12;

  const renderNode = (node: FlowNode) => {
    const color = roleColor(theme, node.role);
    const isInput = node.side === "input";
    const labelX = isInput
      ? node.x - labelGap
      : node.x + DIMENSIONS.nodeWidth + labelGap;
    const midY = node.y + node.height / 2;
    const bandOpacity =
      activeId === null ? 0.35 : activeId === node.id ? 0.7 : 0.12;
    const interactive = Boolean(node.hiddenCount);

    return (
      <Tooltip
        key={node.id}
        title={
          <NodeTooltip
            node={node}
            walletFunded={walletFunded}
            feeRate={feeRate}
          />
        }
        placement={isInput ? "left" : "right"}
        arrow
      >
        <g
          data-testid={`flow-node-${node.id}`}
          tabIndex={0}
          role={interactive ? "button" : undefined}
          aria-label={`${nodeTitle(node, walletFunded)}: ${formatBtc(node.valueSats)}`}
          style={{
            cursor: interactive ? "pointer" : "default",
            outline: "none",
          }}
          onMouseEnter={() => setActiveId(node.id)}
          onMouseLeave={() => setActiveId(null)}
          onFocus={() => setActiveId(node.id)}
          onBlur={() => setActiveId(null)}
          onClick={interactive ? () => expand(node) : undefined}
          onKeyDown={
            interactive
              ? (e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    expand(node);
                  }
                }
              : undefined
          }
        >
          <path
            d={node.bandPath}
            fill={color}
            fillOpacity={bandOpacity}
            style={{ transition: "fill-opacity 150ms" }}
          />
          <rect
            x={node.x}
            y={node.y}
            width={DIMENSIONS.nodeWidth}
            height={node.height}
            rx={2}
            fill={color}
          />
          <text
            x={labelX}
            y={midY - 3}
            textAnchor={isInput ? "end" : "start"}
            fontFamily={fontFamily}
            fontSize={11}
            fill={theme.palette.text.secondary}
          >
            <tspan fontWeight={600} fill={color}>
              {nodeTitle(node, walletFunded)}
            </tspan>
            <tspan> · </tspan>
            <tspan
              fontFamily={interactive ? fontFamily : "monospace"}
              textDecoration={interactive ? "underline" : undefined}
            >
              {nodeDetail(node, feeRate)}
            </tspan>
          </text>
          <text
            x={labelX}
            y={midY + 13}
            textAnchor={isInput ? "end" : "start"}
            fontFamily={fontFamily}
            fontSize={13}
            fontWeight={600}
            fill={theme.palette.text.primary}
          >
            {node.valueSats === null
              ? "Value unknown"
              : formatBtc(node.valueSats)}
          </text>
        </g>
      </Tooltip>
    );
  };

  const outputCount = flow.outputs.length;
  const inputCount = flow.inputs.length;
  const hasExternalOutputs = flow.outputs.some((o) => o.role === "external");
  const hasWalletOutputs = flow.outputs.some(
    (o) => o.role === "wallet" || o.role === "change",
  );

  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          mb: 1,
        }}
      >
        <Typography variant="h6" component="h3">
          {title}
        </Typography>
        <Chip
          size="small"
          variant="outlined"
          label={`${inputCount} input${inputCount === 1 ? "" : "s"} → ${outputCount} output${outputCount === 1 ? "" : "s"}`}
        />
      </Box>

      <Box sx={{ overflowX: "auto" }}>
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width="100%"
          role="img"
          aria-label={`Transaction flow: ${inputCount} inputs to ${outputCount} outputs`}
          style={{
            display: "block",
            margin: "0 auto",
            maxWidth: layout.width,
            minWidth: 600,
            overflow: "visible",
          }}
        >
          <rect
            x={layout.center.x}
            y={layout.center.y}
            width={layout.center.width}
            height={layout.center.height}
            rx={3}
            fill={theme.palette.text.primary}
          />
          {layout.nodes.map(renderNode)}
        </svg>
      </Box>

      {unknownInputs > 0 && (
        <Typography
          variant="caption"
          color="text.secondary"
          component="p"
          sx={{ mt: 1.5 }}
        >
          {unknownInputs === 1
            ? "1 input's value couldn't be looked up with the current blockchain client, so its share of the diagram is estimated."
            : `${unknownInputs} inputs' values couldn't be looked up with the current blockchain client, so their share of the diagram is estimated.`}
        </Typography>
      )}

      <Box
        sx={{
          display: "flex",
          flexWrap: "wrap",
          gap: 3,
          mt: 2,
          pt: 2,
          borderTop: 1,
          borderColor: "divider",
        }}
      >
        <SummaryItem label="Total in" value={formatBtc(summary.totalInSats)} />
        {hasExternalOutputs && walletFunded && (
          <SummaryItem
            label="Sent to recipients"
            value={formatBtc(summary.externalSats)}
          />
        )}
        {hasWalletOutputs && (
          <SummaryItem
            label={walletFunded ? "Back to this wallet" : "Received"}
            value={formatBtc(summary.toWalletSats)}
          />
        )}
        {hasExternalOutputs && !walletFunded && (
          <SummaryItem
            label="To others"
            value={formatBtc(summary.externalSats)}
          />
        )}
        <SummaryItem
          label="Fee"
          value={formatBtc(summary.feeSats)}
          caption={feeRate ? `${feeRate} sat/vB` : undefined}
        />
      </Box>
    </Paper>
  );
};

export default TransactionFlowDiagram;
