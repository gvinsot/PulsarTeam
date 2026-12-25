import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LanguageProvider } from '../../../contexts/LanguageContext.js';
import ChatMessage, { RichAssistantContent } from '../ChatMessage.js';
import { sameRenderedMessage } from '../chatWindow.js';
import type { ConversationMessage } from '../../../types/agent.js';

function render(message: Partial<ConversationMessage>) {
  return renderToStaticMarkup(
    createElement(LanguageProvider, {
      children: createElement(ChatMessage, {
        message: { role: 'assistant', content: '', timestamp: '2026-10-08T10:00:00Z', ...message },
        index: 0,
        isLast: true,
      }),
    })
  );
}

test('Sandbox shows both input estimates beside the timestamp only for measured user messages', () => {
  const inputEstimate = { messageTokens: 7, contextTokens: 12345 };
  const user: ConversationMessage = {
    role: 'user',
    content: 'Hello',
    timestamp: '2026-10-08T10:00:00Z',
  };
  const html = render({ ...user, inputEstimate });
  assert.match(
    html,
    /text-\[10px\][^>]*>.*lucide-clock.*Message ≈ 7 tok.*Context[e]? ≈ 12.345 tok.*<\/p>/u
  );
  assert.equal(sameRenderedMessage(user, { ...user, inputEstimate }), false);
  assert.doesNotMatch(render(user), /≈/);
  assert.doesNotMatch(render({ role: 'assistant', inputEstimate }), /≈/);
});

test('completed sandbox messages keep the transcript instead of the tool-only placeholder', () => {
  const html = render({
    content: '(used tools: read_file)',
    displayContent: '✓ read_file\nFile inspected.',
    thinking: 'Checking <script>untrusted</script>',
  });
  assert.ok(html.includes('File inspected.'));
  assert.ok(html.includes('✓ read_file'));
  assert.ok(!html.includes('(used tools:'));
  assert.ok(html.includes('Checking &lt;script&gt;untrusted&lt;/script&gt;'));
});

test('existing messages and final model responses remain visible', () => {
  assert.ok(render({ content: 'Existing answer' }).includes('Existing answer'));
  assert.ok(
    render({ content: 'Answer', displayContent: '✓ read_file\nAnswer' }).includes('Answer')
  );
});

test('Sandbox commands and MCP targets stay separate from the next model paragraph', () => {
  const text =
    '✓ Running: docker version\ndocker buildx version\n\n✓ MCP: Web Browser → crawl https://example.org/docs\n\nLes tests passent.';
  const live = renderToStaticMarkup(createElement(RichAssistantContent, { text }));
  for (const html of [live, render({ displayContent: text })]) {
    assert.match(
      html,
      /whitespace-pre-line[^>]*>✓ Running: docker version\ndocker buildx version<\/p>/
    );
    assert.match(html, /href="https:\/\/example.org\/docs"/);
    assert.match(html, /<\/a><\/p>\s*<p>Les tests passent\.<\/p>/);
  }
});

test('older single-newline Sandbox transcripts retain line breaks without changing ordinary prose', () => {
  const html = render({
    displayContent: '✓ Running: docker version\nLes tests passent.\n\nOne\ntwo',
  });
  assert.match(
    html,
    /whitespace-pre-line[^>]*>✓ Running: docker version\nLes tests passent\.<\/p>/
  );
  assert.match(html, /<p>One\ntwo<\/p>/);
});

test('reasoning-only responses remain accessible after completion', () => {
  const html = render({ content: '(no response)', thinking: 'Provider reasoning' });
  assert.ok(html.includes('Provider reasoning'));
  assert.match(html, /<details[^>]* open=""/);
});

test('large collapsed reasoning is not mounted until expanded', () => {
  const big = 'x'.repeat(10_000);
  const html = render({ content: 'done', displayContent: 'done', thinking: big });
  assert.ok(html.includes('Thinking'));
  assert.ok(!html.includes(big));
});

test('sameRenderedMessage compares contents, not identity', () => {
  const a: ConversationMessage = { role: 'assistant', content: 'hi', timestamp: 't' };
  assert.equal(sameRenderedMessage(a, { ...a }), true);
  assert.equal(sameRenderedMessage(a, { ...a, content: 'hello' }), false);
  assert.equal(sameRenderedMessage(a, { ...a, thinking: 'new' }), false);
});
