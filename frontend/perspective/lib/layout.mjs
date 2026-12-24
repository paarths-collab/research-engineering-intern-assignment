// Boards read left to right: personas, then discussion/debate, then news.
// Generated analysis cards sit under the headline they describe.
const LANE = { persona: 0, discussion: 320, debate: 320, news: 680, analysis: 680 };
const SIZE = { persona: 120, discussion: 90, debate: 90, news: 230, analysis: 320 };
const WIDTH = 270;
const GAP = 40;

const box = (node) => ({
  x: node.position?.x ?? 0,
  y: node.position?.y ?? 0,
  width: node.width || WIDTH,
  height: node.height || SIZE[node.type] || 150,
});
const overlap = (a, b, gap = 0) =>
  a.x < b.x + b.width + gap && a.x + a.width + gap > b.x
  && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y;

/** First free spot at or below the starting point. */
function below(start, nodes) {
  const spot = { ...start };
  let hit = nodes.find((other) => overlap(spot, other, GAP / 2));
  while (hit) {
    spot.y = hit.y + hit.height + GAP;
    hit = nodes.find((other) => overlap(spot, other, GAP / 2));
  }
  return { x: Math.round(spot.x), y: Math.round(spot.y) };
}

/** Where a new card of this type belongs, given the cards already on the board. */
export function placeNode(type, nodes, origin = { x: 0, y: 0 }) {
  const peer = nodes.find((node) => LANE[node.type] === LANE[type]);
  const anchor = peer || nodes[0];
  const start = anchor
    ? { x: anchor.position.x + LANE[type] - LANE[anchor.type], y: anchor.position.y }
    : { x: origin.x + LANE[type], y: origin.y };
  return below({ ...start, width: WIDTH, height: SIZE[type] || 150 }, nodes.map(box));
}

/** Where a generated card goes: under its headline, otherwise in its own lane. */
export function placeResult(node, nodes) {
  const news = node.type === 'analysis' && nodes.find((other) => other.id === node.data?.newsId);
  if (!news) return placeNode(node.type, nodes);
  const { x, y, height } = box(news);
  return below({ x, y: y + height + GAP, width: WIDTH, height: SIZE.analysis }, nodes.map(box));
}

/** Push cards down until none covers another. Returns the same array when nothing moved. */
export function separate(nodes) {
  const placed = [];
  const moved = new Map();
  [...nodes].sort((a, b) => a.position.y - b.position.y).forEach((node) => {
    const rect = box(node);
    if (placed.some((other) => overlap(rect, other))) {
      const spot = below(rect, placed);
      moved.set(node.id, spot);
      Object.assign(rect, spot);
    }
    placed.push(rect);
  });
  return moved.size ? nodes.map((node) => (moved.has(node.id) ? { ...node, position: moved.get(node.id) } : node)) : nodes;
}
