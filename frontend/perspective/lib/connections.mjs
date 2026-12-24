// Persona -> News, Persona -> Discussion/Debate, Discussion/Debate -> News.
const CONNECTORS = new Set(['discussion', 'debate']);
export const VALID_FLOWS = 'Valid connections: Persona → News, Persona → Discussion/Debate, Discussion/Debate → News.';

const allowed = (source, target) =>
  (source === 'persona' && (target === 'news' || CONNECTORS.has(target)))
  || (CONNECTORS.has(source) && target === 'news');

const OUT = { persona: 'out', discussion: 'out-right', debate: 'out-right' };
const IN = { discussion: 'in-left', debate: 'in-left', news: 'left' };

/**
 * Turn a drag between two cards, in either direction, into an edge.
 * Returns { connection } or { issue } with the reason it cannot be made.
 */
export function resolveConnection(fromId, toId, nodes, edges) {
  if (fromId === toId) return { issue: `A card cannot connect to itself. ${VALID_FLOWS}` };
  const from = nodes.find((node) => node.id === fromId);
  const to = nodes.find((node) => node.id === toId);
  if (!from || !to) return { issue: VALID_FLOWS };
  if (from.data?.generated_output || to.data?.generated_output) {
    return { issue: 'Generated result cards cannot be connected. Use the cards you added.' };
  }
  let pair = null;
  if (allowed(from.type, to.type)) pair = [from, to];
  else if (allowed(to.type, from.type)) pair = [to, from];
  if (!pair) return { issue: `Cannot connect ${from.type} to ${to.type}. ${VALID_FLOWS}` };
  const [source, target] = pair;
  if (edges.some((edge) => edge.source === source.id && edge.target === target.id)) {
    return { issue: 'These two cards are already connected.' };
  }
  return {
    connection: {
      source: source.id, target: target.id, sourceHandle: OUT[source.type], targetHandle: IN[target.type],
    },
  };
}

/** Why the board cannot be simulated yet, or null when it can. */
export function boardIssue(nodes, edges) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const personas = new Map();
  const linked = new Set();
  let direct = false;
  edges.forEach((edge) => {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (!source || !target || source.data?.generated_output || target.data?.generated_output) return;
    if (source.type === 'persona' && target.type === 'news') direct = true;
    if (source.type === 'persona' && CONNECTORS.has(target.type)) {
      personas.set(target.id, (personas.get(target.id) || 0) + 1);
    }
    if (CONNECTORS.has(source.type) && target.type === 'news') linked.add(source.id);
  });
  if (direct || [...linked].some((id) => personas.get(id) >= 2)) return null;
  if ([...linked].some((id) => personas.get(id) === 1)) {
    return 'A discussion or debate needs at least two personas. Connect one more persona to it.';
  }
  return 'Connect your cards first: Persona → News for one view, or two or more Personas → Discussion/Debate → News.';
}
