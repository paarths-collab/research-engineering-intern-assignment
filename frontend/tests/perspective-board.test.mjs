import assert from 'node:assert/strict';
import { test } from 'node:test';
import store from '../perspective/store/graphStore.js';
import { boardIssue, resolveConnection } from '../perspective/lib/connections.mjs';
import { placeNode, separate } from '../perspective/lib/layout.mjs';

const card = (id, type, x = 0, y = 0, extra = {}) => ({ id, type, position: { x, y }, data: { label: id }, ...extra });
const link = (source, target) => ({ id: `${source}-${target}`, source, target });
const covers = (a, b) => Math.abs(a.position.x - b.position.x) < 270 && Math.abs(a.position.y - b.position.y) < 90;

test('cards connect from either end and refusals say why', () => {
  const nodes = [card('p', 'persona'), card('d', 'debate'), card('n', 'news')];
  const { connection } = resolveConnection('d', 'p', nodes, []);
  assert.deepEqual([connection.source, connection.target], ['p', 'd']);
  assert.deepEqual([connection.sourceHandle, connection.targetHandle], ['out', 'in-left']);
  assert.match(resolveConnection('p', 'p', nodes, []).issue, /itself/);
  assert.match(resolveConnection('p', 'd', nodes, [link('p', 'd')]).issue, /already/);
  assert.match(resolveConnection('p', 'q', [...nodes, card('q', 'persona')], []).issue, /persona to persona/);
});

test('a debate needs two personas and a headline', () => {
  const nodes = [card('p', 'persona'), card('q', 'persona'), card('d', 'debate'), card('n', 'news')];
  assert.match(boardIssue(nodes, []), /Connect your cards/);
  assert.match(boardIssue(nodes, [link('p', 'd'), link('d', 'n')]), /two personas/);
  assert.equal(boardIssue(nodes, [link('p', 'd'), link('q', 'd'), link('d', 'n')]), null);
  assert.equal(boardIssue(nodes, [link('p', 'n')]), null);
});

test('new cards never land on existing ones, and grown cards push others down', () => {
  const nodes = [];
  for (const type of ['news', 'persona', 'debate', 'persona', 'discussion', 'news', 'persona']) {
    const next = { ...card(`c${nodes.length}`, type), position: placeNode(type, nodes) };
    assert.ok(!nodes.some((other) => covers(next, other)));
    nodes.push(next);
  }
  const tidy = separate([card('a', 'debate', 0, 0, { width: 270, height: 400 }), card('b', 'debate', 0, 120, { width: 270, height: 90 })]);
  assert.ok(tidy[1].position.y >= 400);
  assert.equal(separate(tidy), tidy);
});

test('a result keeps edits made while waiting and is ignored after a reset', () => {
  const start = () => {
    store.getState().loadBoard({
      nodes: [card('p', 'persona'), card('q', 'persona', 0, 200), card('n', 'news', 680, 0)],
      edges: [link('p', 'n'), link('q', 'n')],
    });
    return store.getState().startSimulation();
  };
  const result = {
    nodes: [card('p', 'persona'), card('q', 'persona'), card('n', 'news'), { ...card('analysis-n', 'analysis'), data: { newsId: 'n' } }],
    edges: [link('p', 'n'), link('q', 'n'), link('n', 'analysis-n'), link('q', 'analysis-n')],
  };
  const run = start();
  const state = store.getState();
  state.onNodesChange([{ id: 'p', type: 'position', position: { x: 50, y: 60 } }]);
  state.deleteNode('q');
  state.addNode(card('late', 'persona', 0, 400));
  state.applySimulationResult(result, run);
  const { nodes, edges, isSimulating } = store.getState();
  assert.deepEqual(nodes.map((node) => node.id).sort(), ['analysis-n', 'late', 'n', 'p']);
  assert.deepEqual(nodes.find((node) => node.id === 'p').position, { x: 50, y: 60 });
  assert.deepEqual(edges.map((edge) => edge.id).sort(), ['n-analysis-n', 'p-n']);
  assert.equal(isSimulating, false);

  const stale = start();
  store.getState().resetGraph();
  store.getState().applySimulationResult(result, stale);
  assert.equal(store.getState().nodes.length, 0);
});

test('a merged result does not wire extra personas into the card, and focusing clears line selection', () => {
  store.getState().loadBoard({
    nodes: ['p', 'q', 'r'].map((id) => card(id, 'persona')).concat(card('d', 'debate'), card('n', 'news')),
    edges: [link('p', 'd'), link('q', 'd'), link('d', 'n'), link('r', 'n')],
  });
  const run = store.getState().startSimulation();
  const { nodes, edges } = store.getState();
  const output = { ...card('debate-n', 'debate'), data: { newsId: 'n', generated_output: true, connectorIds: ['d'] } };
  store.getState().applySimulationResult({
    nodes: [...nodes, output],
    edges: [...edges, link('debate-n', 'n'), link('p', 'debate-n'), link('q', 'debate-n'), link('r', 'debate-n')],
  }, run);
  assert.deepEqual(store.getState().edges.map((edge) => edge.id), ['p-d', 'q-d', 'd-n', 'r-n']);

  store.getState().onEdgesChange([{ id: 'p-d', type: 'select', selected: true }]);
  store.getState().focusNode('n');
  store.getState().deleteSelectedNodes();
  assert.ok(store.getState().edges.some((edge) => edge.id === 'p-d'));
});
