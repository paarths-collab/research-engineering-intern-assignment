// Stand-ins for AI answers while the backend starts and no saved answer exists.
//
// Each one is assembled from the bundled API data for the same item (real counts, headlines and
// sources) and says it is a sample. Nothing here is model output or a claim beyond that data.
const NOTE = 'Sample summary, assembled from saved project data while the live AI starts.';
const NETWORK = '/api/network/intelligence';

const day = (value) => String(value || '').slice(0, 10);
const list = (items) => items.filter(Boolean).join(', ');
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const doc = (...parts) => [`*${NOTE}*`, ...parts].filter(Boolean).join('\n\n');
const plain = (...parts) => [NOTE, ...parts].filter(Boolean).join('\n\n'); // for panels that do not render Markdown
const bullets = (items) => items.map((item) => `- ${item}`).join('\n');

const domains = (tree) => (tree?.children || []).flatMap((group) => group.children || [])
  .sort((a, b) => b.loc - a.loc);
const narratives = async (load) =>
  (await load(`${NETWORK}/narratives?min_authors=1&min_subreddits=0&limit=300`))?.items || [];

async function volume(load, start, end) {
  const data = await load('/api/stream/api/timeline-volume');
  if (!data) return null;
  const communities = Object.entries(data.series || {}).map(([name, days]) => {
    const inside = days.filter((item) => item.date >= start && item.date <= end);
    return { name, days: inside, posts: inside.reduce((sum, item) => sum + item.count, 0) };
  }).filter((item) => item.posts > 0).sort((a, b) => b.posts - a.posts);
  return { communities, total: communities.reduce((sum, item) => sum + item.posts, 0) };
}

async function intelligenceBrief({ subreddit }, load) {
  const [tree, scores] = await Promise.all([load(`/api/treemap/${subreddit}`), load('/api/echo-scores')]);
  const entries = domains(tree);
  if (!entries.length) return null;
  const sum = (items) => items.reduce((total, item) => total + item.loc, 0);
  // Text posts and Reddit-hosted media are posts, not links to a source.
  const sources = entries.filter((item) => !/^self\.|(^|\.)redd\.it$|(^|\.)reddit\.com$/i.test(item.name));
  const linked = sum(sources);
  const top = sources.slice(0, 5);
  const share = Math.round((sum(top) / linked) * 100);
  const rank = (scores || []).findIndex((item) => item.subreddit === subreddit) + 1;
  return {
    subreddit,
    brief: doc(
      `## Overview\nr/${subreddit} has ${count(sum(entries), 'post')} in this dataset. `
        + (linked ? `${linked} of them link to ${count(sources.length, 'outside source')}; the rest are text posts or Reddit-hosted media.`
          : 'None link to an outside source: they are text posts or Reddit-hosted media.')
        + (rank ? ` It ranks ${rank} of ${scores.length} communities by number of distinct domains.` : ''),
      linked > 0 && `## Most shared sources\n${bullets(top.map((item) => `**${item.name}**: ${count(item.loc, 'post')}`))}`,
      sources.length > 5 && `## Concentration\nThe top 5 sources account for ${share}% of the outside links. `
        + (share >= 50 ? 'Attention is concentrated in a few places.' : 'Attention is spread across many sources.'),
    ),
  };
}

async function sourceAnalysis({ domain, subreddit, narratives: titles = [] }, load) {
  const [here, everywhere] = await Promise.all([load(`/api/treemap/${subreddit || 'all'}`), load('/api/treemap/all')]);
  const posts = domains(here).find((item) => item.name === domain)?.loc || 0;
  const overall = domains(everywhere).find((item) => item.name === domain)?.loc || 0;
  if (!posts && !overall) return null;
  const place = subreddit && subreddit !== 'all' ? `r/${subreddit}` : 'the dataset';
  return {
    analysis: `${NOTE} ${domain} appears in ${count(posts, 'post')} in ${place}`
      + (place !== 'the dataset' ? `, out of ${count(overall, 'post')} across all communities.` : '.')
      + (titles?.length ? ` Recent headlines: ${titles.slice(0, 3).join('; ')}.` : ''),
    generation: 'sample',
  };
}

async function topics({ start_date: start, end_date: end }, load) {
  const found = await volume(load, start, end);
  if (!found?.total) return null;
  return {
    start_date: start, end_date: end, sample: true,
    // r/worldpolitics is unmoderated and mostly off-topic, so its headlines make poor examples.
    topics: found.communities.filter((item) => item.name !== 'worldpolitics').slice(0, 5).map(({ name, days, posts }) => {
      const busiest = [...days].filter((item) => item.top_headline).sort((a, b) => b.count - a.count);
      return {
        topic: busiest[0]?.top_headline || `Discussion in r/${name}`,
        subreddits: [`r/${name}`],
        key_claim: `Sample: top headline on r/${name}'s busiest day in this window (${count(posts, 'post')} in total).`,
        example_headlines: busiest.slice(1, 4).map((item) => item.top_headline),
      };
    }),
  };
}

async function topicAnalysis({ topic, start_date: start, end_date: end }, load) {
  const [found, items] = await Promise.all([volume(load, start, end), narratives(load)]);
  if (!found?.total) return null;
  const days = new Map();
  found.communities.forEach((community) => community.days.forEach((item) => {
    days.set(item.date, (days.get(item.date) || 0) + item.count);
  }));
  const [peak, peakPosts] = [...days].sort((a, b) => b[1] - a[1])[0];
  const spreading = items.filter((item) => day(item.first_seen) >= start && day(item.first_seen) <= end
    && item.subreddit_count > 1).slice(0, 4);
  return {
    topic, start_date: start, end_date: end, sample: true,
    total_posts: found.total,
    top_subreddits: found.communities.slice(0, 5).map(({ name, posts }) => [name, posts]),
    top_domains: [], bridge_authors: null, // not in the bundled data
    brief: doc(
      `**WINDOW**\n${count(found.total, 'post')} from ${start} to ${end}, across ${found.communities.length} communities. This covers the whole window, not only posts on the selected topic.`,
      `**PEAK**\n${peak} was the busiest day, with ${count(peakPosts, 'post')}.`,
      `**MOST ACTIVE**\n${bullets(found.communities.slice(0, 4).map(({ name, posts }) => `r/${name}: ${count(posts, 'post')}`))}`,
      spreading.length > 0 && `**STORIES THAT SPREAD**\n${bullets(spreading.map((item) => `${item.title} (${item.subreddit_count} communities)`))}`,
    ),
  };
}

async function narrativeReport(id, load) {
  const [items, overlay] = await Promise.all([narratives(load), load(`${NETWORK}/narrative/${id}/overlay`)]);
  const item = items.find((entry) => entry.narrative_id === id);
  if (!item) return null;
  const edges = overlay?.edges || [];
  const path = edges.length ? [edges[0].source, ...edges.map((edge) => edge.target)].map((name) => `r/${name.replace('sub::', '')}`) : [];
  return {
    narrative_id: id, sample: true,
    report: plain(
      item.title,
      `ORIGIN\nFirst seen on ${day(item.first_seen)} in r/${item.starter_subreddit}, linking to ${item.primary_domain}.`,
      `SPREAD\nShared by ${count(item.author_count, 'author')} in ${item.subreddit_count === 1 ? '1 community' : `${item.subreddit_count} communities`}. Spread score: ${item.spread_score}.`,
      path.length > 0 && `PATH\n${path.join(' → ')}`,
    ),
  };
}

async function eventReport(id, load) {
  const event = await load(`/api/globe/events/${id}`);
  if (!event) return null;
  const metrics = event.reddit_metrics || {};
  const sources = (event.news_sources || []).slice(0, 4);
  const implications = (event.strategic_implications || []).slice(0, 3);
  return {
    event_id: id, sample: true, cached: false,
    analysis_report: plain(
      `**${event.title}**`,
      event.summary,
      `**Signal**\nRisk level ${event.risk_level}, impact score ${event.impact_score}. `
        + `Reddit score ${metrics.total_score ?? 0} with ${count(metrics.total_comments ?? 0, 'comment')}.`,
      implications.length > 0 && `**Implications**\n${bullets(implications)}`,
      sources.length > 0 && `**Coverage**\n${bullets(sources.map((item) => `${item.title} (${item.source})`))}`,
    ),
  };
}

async function chatbot({ query, history }, load) {
  if (history?.length) return null; // a follow-up is about the conversation, not about the example
  const reply = (answer) => ({ answer: doc(answer), answer_mode: 'sample', llm_used: false });
  // Only the page's own example questions: a similar question may ask something else.
  if (query === 'What data do you have, and which dates does it cover?') {
    const [health, tree, names] = await Promise.all([load('/api/chatbot/health'), load('/api/treemap/all'), load('/api/subreddits')]);
    const { start, end } = health?.dataset_date_range || {};
    const posts = domains(tree).reduce((sum, item) => sum + item.loc, 0);
    return start && posts && names ? reply(`A snapshot of ${count(posts, 'Reddit post')} from ${start} to ${end}, `
      + `from ${names.subreddits.length} communities:\n\n${bullets(names.subreddits.map((name) => `r/${name}`))}`) : null;
  }
  if (query === 'Which narratives spread the furthest, and who posted them first?') {
    const top = [...await narratives(load)].sort((a, b) => b.spread_score - a.spread_score).slice(0, 4);
    return top.length ? reply(`The highest spread scores (posts × communities) belong to:\n\n${bullets(top.map((item) =>
      `${item.title} (${item.spread_score}), first posted by u/${item.starter_author} in r/${item.starter_subreddit}`))}`) : null;
  }
  if (query === 'What was the biggest spike in posts, and what was in the news then?') {
    const spikes = (await load('/api/stream/api/timeline-volume'))?.spikes || [];
    const top = [...spikes].sort((a, b) => b.post_count - a.post_count).slice(0, 3);
    return top.length ? reply(`The largest peaks, each with its top headline:\n\n${bullets(top.map((item) =>
      `${item.date}, ${count(item.post_count, 'post')}: ${item.top_headline}`))}`) : null;
  }
  return null;
}

/** What a persona's description says about how it reads the news. */
function lens(data) {
  const text = String(data.description || '');
  const part = text.match(/News Interpretation:\s*([^\n]*?)(?=\s*\d\.\s|\n|$)/i)?.[1] || text.split(/(?<=\.)\s/)[0];
  return part.trim().replace(/\.$/, '') || 'a general reading of the news';
}

const NOTICE = 'Sample output: built from the persona descriptions and the headline, not written by the AI model or observed in real communities.';
const label = { generation: 'sample', simulated: true };

function simulate({ nodes = [], edges = [], debate_rounds: rounds = 1 }) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const personasInto = (id) => edges.filter((edge) => edge.target === id && byId.get(edge.source)?.type === 'persona')
    .map((edge) => byId.get(edge.source));
  const outputs = [];
  const added = [];

  nodes.filter((node) => node.type === 'news').forEach((news) => {
    const title = news.data.label;
    const points = [...(news.data.strategic_implications || []), String(news.data.description || '').split(' | ')[0].split(/(?<=\.)\s/)[0]].filter(Boolean);
    const point = (index) => String(points[index % points.length] || title).replace(/\.$/, '');
    const connectors = edges.filter((edge) => edge.target === news.id && ['debate', 'discussion'].includes(byId.get(edge.source)?.type))
      .map((edge) => byId.get(edge.source)).filter((node) => personasInto(node.id).length >= 2);
    const connector = connectors.find((node) => node.type === 'debate') || connectors[0];
    const mode = connector?.type || 'analysis';
    const personas = [...new Set([...personasInto(news.id), ...connectors.flatMap((node) => personasInto(node.id))])];
    if (!personas.length) return;

    const reactions = personas.map((persona, index) => ({
      personaId: persona.id, persona: persona.data.label, mode, ...label,
      reaction: `Lens: ${lens(persona.data)}.\n\nReading "${title}" this way, the part to weigh first is: ${point(index)}.`,
    }));
    const says = [
      (persona, index) => `My starting point: ${lens(persona.data)}. On this headline I would look first at this: ${point(index)}.`,
      (persona, index) => `${personas[(index + 1) % personas.length].data.label} starts from a different place. I would ask how that view accounts for this: ${point(index + 1)}.`,
      (persona) => `My lens has not changed (${lens(persona.data)}), but the open question for all of us is what further reporting confirms.`,
    ];
    const exchange = connector ? says.slice(0, Math.max(1, Math.min(rounds, says.length))).map((say, index) => ({
      round: index + 1, title: `Round ${index + 1}`, summary: '', ...label,
      turns: personas.map((persona, at) => ({ persona: persona.data.label, text: say(persona, at), ...label })),
    })) : [];
    const id = `${mode}-${news.id}`;
    outputs.push({
      id, type: mode, position: news.position,
      data: {
        label: { debate: 'Debate', discussion: 'Discussion', analysis: 'Analysis' }[mode],
        newsId: news.id, personaCount: personas.length, simulated: true,
        summary: 'Sample result. Simulate again when the live backend is ready for the AI version.',
        reactions, rounds: exchange, generation: { reactions: { sample: reactions.length } },
        ...(connector && {
          generated_output: true,
          connectorIds: connectors.filter((node) => node.type === mode).map((node) => node.id),
        }),
      },
    });
    const line = (source, target) => added.push({ id: `e-${source}-${target}`, source, target, type: 'smoothstep', animated: true });
    if (connector) line(id, news.id); else line(news.id, id);
    personas.forEach((persona) => line(persona.id, id));
  });
  if (!outputs.length) return null;
  const modes = outputs.map((node) => node.type);
  return {
    nodes: [...nodes, ...outputs], edges: [...edges, ...added],
    result_type: ['debate', 'discussion', 'analysis'].find((mode) => modes.includes(mode)),
    summary: 'Sample result shown while the live AI starts.',
    simulated: true, sample: true, simulation_notice: NOTICE,
    generation: { reactions: { sample: outputs.reduce((sum, node) => sum + node.data.reactions.length, 0) } },
  };
}

const ROUTES = [
  [/^\/api\/intelligence-brief$/, (_, body, load) => intelligenceBrief(body, load)],
  [/^\/api\/ai-analysis$/, (_, body, load) => sourceAnalysis(body, load)],
  [/^\/api\/chatbot\/query$/, (_, body, load) => chatbot(body, load)],
  [/^\/api\/stream\/api\/extract-topics$/, (_, body, load) => topics(body, load)],
  [/^\/api\/stream\/api\/topic-analysis$/, (_, body, load) => topicAnalysis(body, load)],
  [/^\/api\/network\/intelligence\/narrative\/([^/]+)\/analyze$/, ([, id], _, load) => narrativeReport(id, load)],
  [/^\/api\/globe\/events\/([^/]+)\/analyze$/, ([, id], _, load) => eventReport(id, load)],
  [/^\/api\/perspective\/simulate$/, (_, body) => simulate(body)],
];

/** A labelled sample for this request, or null. load(path) returns bundled GET data or null. */
export async function sampleAnswer(input, body, load) {
  const path = decodeURIComponent(new URL(input, 'http://sample.local').pathname);
  for (const [pattern, build] of ROUTES) {
    const match = path.match(pattern);
    if (!match) continue;
    try {
      return await build(match, body ? JSON.parse(body) : {}, load);
    } catch {
      return null; // unexpected data: fall back to waiting for the live answer
    }
  }
  return null;
}
