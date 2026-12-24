import { create } from 'zustand';
import { applyNodeChanges, applyEdgeChanges, addEdge } from 'reactflow';
import { placeResult } from '../lib/layout.mjs';

const ensureUniqueNodeId = (desiredId, existingNodes) => {
  const used = new Set(existingNodes.map((n) => n.id));
  if (!used.has(desiredId)) return desiredId;

  let suffix = 1;
  let candidate = `${desiredId}-${suffix}`;
  while (used.has(candidate)) {
    suffix += 1;
    candidate = `${desiredId}-${suffix}`;
  }
  return candidate;
};

const dedupeNodesById = (nodes) => {
  const out = [];
  const seen = new Set();
  nodes.forEach((node) => {
    if (!node || !node.id || seen.has(node.id)) return;
    seen.add(node.id);
    out.push(node);
  });
  return out;
};

const dedupeEdges = (edges) => {
  const out = [];
  const seenIds = new Set();
  const seenPairs = new Set();

  edges.forEach((edge) => {
    if (!edge || !edge.source || !edge.target) return;
    const id = String(edge.id || '');
    const pair = `${edge.source}=>${edge.target}`;
    if (id && seenIds.has(id)) return;
    if (seenPairs.has(pair)) return;
    if (id) seenIds.add(id);
    seenPairs.add(pair);
    out.push(edge);
  });

  return out;
};

const makeUniqueEdgeId = (connection, existingEdges) => {
  const used = new Set(existingEdges.map((e) => String(e.id || '')));
  const source = String(connection.source || 'source');
  const target = String(connection.target || 'target');
  const sourceHandle = String(connection.sourceHandle || '');
  const targetHandle = String(connection.targetHandle || '');

  const base = `e-${source}-${sourceHandle}-${target}-${targetHandle}`;
  if (!used.has(base)) return base;

  let suffix = 1;
  let candidate = `${base}-${suffix}`;
  while (used.has(candidate)) {
    suffix += 1;
    candidate = `${base}-${suffix}`;
  }
  return candidate;
};

const useGraphStore = create((set, get) => ({
  nodes: [],
  edges: [],
  isSimulating: false,
  simulationResult: null,
  debateRounds: 3,
  board: 0, // changes when the board is cleared or replaced, so a late result is not applied to it

  onNodesChange: (changes) =>
    set({ nodes: applyNodeChanges(changes, get().nodes) }),

  onEdgesChange: (changes) =>
    set({ edges: applyEdgeChanges(changes, get().edges) }),

  onConnect: (connection) =>
    set(() => {
      const currentEdges = get().edges;
      const exists = currentEdges.some((e) =>
        e.source === connection.source
        && e.target === connection.target
        && (e.sourceHandle || null) === (connection.sourceHandle || null)
        && (e.targetHandle || null) === (connection.targetHandle || null)
      );

      if (exists) {
        return { edges: currentEdges };
      }

      const id = makeUniqueEdgeId(connection, currentEdges);
      const next = addEdge({ ...connection, id, type: 'smoothstep', animated: true }, currentEdges);
      return { edges: dedupeEdges(next) };
    }),

  addNode: (node) =>
    set(() => {
      const current = get().nodes;
      const safeId = ensureUniqueNodeId(node.id, current);
      const safeNode = safeId === node.id ? node : { ...node, id: safeId };
      return { nodes: [...current, safeNode] };
    }),

  deleteNode: (nodeId) =>
    set({
      nodes: get().nodes.filter((n) => n.id !== nodeId),
      edges: get().edges.filter((e) => e.source !== nodeId && e.target !== nodeId),
    }),

  deleteSelectedNodes: () => {
    const selectedIds = new Set(get().nodes.filter((n) => n.selected).map((n) => n.id));
    if (selectedIds.size === 0 && !get().edges.some((e) => e.selected)) return;

    set({
      nodes: get().nodes.filter((n) => !selectedIds.has(n.id)),
      edges: get().edges.filter((e) => !e.selected && !selectedIds.has(e.source) && !selectedIds.has(e.target)),
    });
  },

  focusNode: (nodeId) =>
    set({
      nodes: get().nodes.map((n) => ({ ...n, selected: n.id === nodeId })),
      edges: get().edges.map((e) => (e.selected ? { ...e, selected: false } : e)),
    }),

  resetGraph: () =>
    set({ nodes: [], edges: [], simulationResult: null, isSimulating: false, board: get().board + 1 }),

  loadBoard: ({ nodes, edges }) =>
    set({ nodes, edges, simulationResult: null, isSimulating: false, board: get().board + 1 }),

  setNodes: (nodes) => set({ nodes }),

  /** Remember what was sent, so edits made while waiting survive the answer. */
  startSimulation: () => {
    const { nodes, edges, board } = get();
    set({ isSimulating: true });
    return { board, nodeIds: new Set(nodes.map((n) => n.id)), edgeIds: new Set(edges.map((e) => e.id)) };
  },

  /** False when the failed run belonged to a board that is gone. */
  failSimulation: (run) => {
    if (run.board !== get().board) return false;
    set({ isSimulating: false });
    return true;
  },

  setDebateRounds: (v) => {
    const parsed = Number(v);
    const safe = Number.isFinite(parsed) ? Math.max(1, Math.min(20, Math.round(parsed))) : 3;
    set({ debateRounds: safe });
  },

  applySimulationResult: (result, run = null) => {
    if (run && run.board !== get().board) return;
    const rawNodes = Array.isArray(result.nodes) ? result.nodes : [];
    const rawEdges = Array.isArray(result.edges) ? result.edges : [];
    // Replace a requested connector only when exactly one output belongs to it.
    // Shared connectors and mixed boards keep every per-headline result.
    const outputsByConnector = new Map();
    rawNodes.forEach((node) => {
      if (!node.data?.generated_output) return;
      (node.data?.connectorIds || []).forEach((id) => {
        const outputs = outputsByConnector.get(id) || [];
        outputs.push(node);
        outputsByConnector.set(id, outputs);
      });
    });
    const replacements = new Map();
    const mergedNodes = new Map();
    rawNodes.forEach((node) => {
      const outputs = outputsByConnector.get(node.id) || [];
      const output = outputs[0];
      if (outputs.length !== 1 || output?.type !== node.type || output.data?.connectorIds?.length !== 1) return;
      replacements.set(output.id, node.id);
      mergedNodes.set(node.id, {
        ...node,
        data: { ...node.data, ...output.data, generated_output: false },
      });
    });
    const uniqueKeptNodes = dedupeNodesById(rawNodes
      .filter((node) => !replacements.has(node.id))
      .map((node) => mergedNodes.get(node.id) || node));

    const keptIds = new Set(uniqueKeptNodes.map((n) => n.id));
    // A merged output's own edges go with it: the card already has the lines the user drew, and
    // moving extra ones onto it would add personas to later runs that the user never connected.
    const keptEdges = dedupeEdges(rawEdges.filter((edge) => keptIds.has(edge.source) && keptIds.has(edge.target)));

    if (!run) {
      set({ nodes: uniqueKeptNodes, edges: keptEdges, simulationResult: result, isSimulating: false });
      return;
    }

    // The board stays editable while waiting: keep moves, additions and removals made since then.
    const current = new Map(get().nodes.map((n) => [n.id, n]));
    const removed = (id) => run.nodeIds.has(id) && !current.has(id);
    const outputs = [];
    const nodes = [];
    uniqueKeptNodes.forEach((node) => {
      const before = current.get(node.id);
      if (before) nodes.push({ ...node, position: before.position, selected: before.selected });
      else if (!removed(node.id) && !removed(node.data?.newsId)) outputs.push(node);
    });
    const present = new Set(nodes.map((n) => n.id));
    current.forEach((node) => {
      if (!run.nodeIds.has(node.id) && !present.has(node.id)) nodes.push(node);
    });
    outputs.forEach((node) => nodes.push({ ...node, position: placeResult(node, nodes) }));

    const ids = new Set(nodes.map((n) => n.id));
    const currentEdges = get().edges;
    const currentEdgeIds = new Set(currentEdges.map((e) => e.id));
    const edges = dedupeEdges([
      ...keptEdges.filter((e) => !run.edgeIds.has(e.id) || currentEdgeIds.has(e.id)),
      ...currentEdges.filter((e) => !run.edgeIds.has(e.id)),
    ]).filter((e) => ids.has(e.source) && ids.has(e.target));
    set({ nodes, edges, simulationResult: result, isSimulating: false });
  }
}));

export default useGraphStore;
