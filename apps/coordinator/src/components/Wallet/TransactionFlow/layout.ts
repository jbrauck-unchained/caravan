import { FlowEntry, FlowRole, TransactionFlow, summarizeFlow } from "./model";

/**
 * Pure layout for the flow diagram. Everything is computed from the data in
 * SVG user units, so rendering needs no DOM measurement and the result can be
 * unit tested.
 *
 * Inputs stack on the left, outputs (then the fee) on the right, and every
 * entry is joined to a central bar by a band whose thickness grows with its
 * value. Each band also has a minimum thickness so dust and small fees stay
 * visible next to large amounts.
 */

export const DIMENSIONS = {
  width: 880,
  labelWidth: 260,
  nodeWidth: 8,
  centerWidth: 12,
  /** Minimum band thickness. */
  minBand: 3,
  /** Minimum vertical space per entry; fits two lines of label text. */
  rowHeight: 44,
  rowGap: 8,
};

export interface FlowNode {
  id: string;
  side: "input" | "output";
  role: FlowRole;
  /** The entry this node draws, or `undefined` for a "+N more" node. */
  entry?: FlowEntry;
  /** Number of entries folded into a "+N more" node. */
  hiddenCount?: number;
  valueSats: number | null;
  /** Bar rectangle. */
  x: number;
  y: number;
  height: number;
  /** Band joining the bar to the central bar. */
  bandPath: string;
}

export interface FlowLayout {
  width: number;
  height: number;
  center: { x: number; y: number; width: number; height: number };
  nodes: FlowNode[];
}

interface LayoutOptions {
  /** Entries shown per side before the rest fold into a "+N more" node. */
  maxVisible?: number;
  expandInputs?: boolean;
  expandOutputs?: boolean;
}

interface Item {
  id: string;
  role: FlowRole;
  entry?: FlowEntry;
  hiddenCount?: number;
  valueSats: number | null;
  /** Value used for sizing; unknown values get an estimate. */
  weight: number;
}

const round = (n: number) => Math.round(n * 100) / 100;

const bandPath = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  thickness: number,
) => {
  const mid = round((x0 + x1) / 2);
  const [a, b, c, d] = [x0, y0, x1, y1].map(round);
  const t = round(thickness);
  return (
    `M${a},${b} C${mid},${b} ${mid},${d} ${c},${d} ` +
    `L${c},${round(d + t)} C${mid},${round(d + t)} ${mid},${round(b + t)} ${a},${round(b + t)} Z`
  );
};

/**
 * Give entries with unknown values an even share of whatever value is
 * unaccounted for, so the diagram stays balanced.
 */
const resolveWeights = (
  entries: FlowEntry[],
  sideTotal: number | null,
): number[] => {
  const known = entries.filter((e) => e.valueSats !== null);
  const unknownCount = entries.length - known.length;
  const knownSum = known.reduce((s, e) => s + (e.valueSats as number), 0);
  let share = 0;
  if (unknownCount > 0) {
    const remainder = sideTotal === null ? 0 : sideTotal - knownSum;
    share =
      remainder > 0
        ? remainder / unknownCount
        : knownSum / Math.max(known.length, 1);
  }
  return entries.map((e) => e.valueSats ?? share);
};

/**
 * Fold entries past `maxVisible` into a single "+N more" item. Pinned
 * entries are never folded: on the output side these are payments back to
 * the wallet (change, or what was received), which matter most when checking
 * a transaction. Visible entries keep transaction order, with the "+N more"
 * item after the unpinned ones.
 */
const fold = (
  entries: FlowEntry[],
  weights: number[],
  maxVisible: number,
  expanded: boolean,
  side: "input" | "output",
  isPinned: (entry: FlowEntry) => boolean = () => false,
): Item[] => {
  const items: Item[] = entries.map((entry, i) => ({
    id: entry.id,
    role: entry.role,
    entry,
    valueSats: entry.valueSats,
    weight: weights[i],
  }));
  if (expanded || items.length <= maxVisible) return items;

  const pinned = items.filter((item) => isPinned(item.entry as FlowEntry));
  const foldable = items.filter((item) => !isPinned(item.entry as FlowEntry));
  const keep = Math.max(1, maxVisible - 1 - pinned.length);
  if (foldable.length <= keep + 1) return items;

  const rest = foldable.slice(keep);
  const roles = new Set(rest.map((item) => item.role));
  const values = rest.map((item) => item.valueSats);
  const more: Item = {
    id: `${side}-more`,
    role: roles.size === 1 ? rest[0].role : "unknown",
    hiddenCount: rest.length,
    valueSats: values.includes(null)
      ? null
      : (values as number[]).reduce((a, b) => a + b, 0),
    weight: rest.reduce((s, item) => s + item.weight, 0),
  };
  return [...foldable.slice(0, keep), more, ...pinned];
};

/** Split `total` into bar heights that grow with weight, each ≥ minBand. */
const barHeights = (items: Item[], total: number, minBand: number) => {
  const weightSum = items.reduce((s, item) => s + item.weight, 0);
  const free = total - items.length * minBand;
  return items.map((item) =>
    weightSum > 0
      ? minBand + (item.weight / weightSum) * free
      : total / items.length,
  );
};

export function layoutFlow(
  flow: TransactionFlow,
  {
    maxVisible = 6,
    expandInputs = false,
    expandOutputs = false,
  }: LayoutOptions = {},
): FlowLayout {
  const {
    width,
    labelWidth,
    nodeWidth,
    centerWidth,
    minBand,
    rowHeight,
    rowGap,
  } = DIMENSIONS;
  const { totalInSats } = summarizeFlow(flow);

  const inputItems = fold(
    flow.inputs,
    resolveWeights(flow.inputs, totalInSats),
    maxVisible,
    expandInputs,
    "input",
  );
  // Output values always come from the transaction itself, so they're known.
  const outputItems = fold(
    flow.outputs,
    flow.outputs.map((output) => output.valueSats ?? 0),
    maxVisible,
    expandOutputs,
    "output",
    (output) => output.role === "wallet" || output.role === "change",
  );
  // The fee is always drawn last and never folded away.
  if (flow.feeSats !== null) {
    const fee: FlowEntry = { id: "fee", role: "fee", valueSats: flow.feeSats };
    outputItems.push({ ...fee, entry: fee, weight: flow.feeSats });
  }

  // Both sides carry the same total so their bands meet the central bar
  // edge to edge.
  const rows = Math.max(inputItems.length, outputItems.length, 1);
  const centerHeight = Math.max(120, rows * rowHeight * 0.6);
  const inputBars = barHeights(inputItems, centerHeight, minBand);
  const outputBars = barHeights(outputItems, centerHeight, minBand);

  const slot = (bar: number) => Math.max(rowHeight, bar + rowGap);
  const columnHeight = (bars: number[]) =>
    bars.reduce((s, bar) => s + slot(bar), 0);
  const height = Math.ceil(
    Math.max(columnHeight(inputBars), columnHeight(outputBars), centerHeight),
  );

  const center = {
    x: width / 2 - centerWidth / 2,
    y: (height - centerHeight) / 2,
    width: centerWidth,
    height: centerHeight,
  };

  const place = (
    items: Item[],
    bars: number[],
    side: "input" | "output",
  ): FlowNode[] => {
    const x = side === "input" ? labelWidth : width - labelWidth - nodeWidth;
    let slotTop = (height - columnHeight(bars)) / 2;
    let centerTop = center.y;
    return items.map((item, i) => {
      const bar = bars[i];
      const y = slotTop + (slot(bar) - bar) / 2;
      const path =
        side === "input"
          ? bandPath(x + nodeWidth, y, center.x, centerTop, bar)
          : bandPath(center.x + centerWidth, centerTop, x, y, bar);
      slotTop += slot(bar);
      centerTop += bar;
      return {
        id: item.id,
        side,
        role: item.role,
        entry: item.entry,
        hiddenCount: item.hiddenCount,
        valueSats: item.valueSats,
        x,
        y: round(y),
        height: round(bar),
        bandPath: path,
      };
    });
  };

  return {
    width,
    height,
    center,
    nodes: [
      ...place(inputItems, inputBars, "input"),
      ...place(outputItems, outputBars, "output"),
    ],
  };
}
