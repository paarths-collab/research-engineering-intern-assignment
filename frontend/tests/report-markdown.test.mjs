import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportMarkdown } from '../lib/reportMarkdown.mjs';

test('section titles become headings however the model wrote them', () => {
  assert.equal(reportMarkdown('**Event Summary**  \nText.'), '### Event Summary\n\nText.');
  assert.equal(reportMarkdown('**Key Developments:**\n- one'), '### Key Developments\n\n- one');
  assert.equal(reportMarkdown('Narrative Summary\n\nThe story spread.'), '### Narrative Summary\n\nThe story spread.');
  assert.equal(reportMarkdown('## Kept\n\nText.'), '## Kept\n\nText.');
});

test('tables, lists and ordinary text are left alone', () => {
  const table = 'Intro.\n\n| Source | Tone |\n|---|---|\n| Reddit | *No data* |';
  assert.equal(reportMarkdown(table), table);
  assert.equal(reportMarkdown('| a<br>b | c |'), '| a; b | c |');
  assert.equal(reportMarkdown('• one\n• **two**: x'), '- one\n- **two**: x');
  assert.equal(reportMarkdown('A short sentence.\n\nAnother one.'), 'A short sentence.\n\nAnother one.');
  for (const text of ['Intro.\n\nNo clear evidence exists\n\nNext.', '1. **Foo**\n\n   Bar Baz\n\n2. x', 'Intro.\n\nHigh (75%)\n\nx.', 'Intro.\n\nThe End']) {
    assert.equal(reportMarkdown(text), text);
  }
  assert.equal(reportMarkdown('One line answer'), 'One line answer');
  assert.equal(reportMarkdown(null), '');
});
