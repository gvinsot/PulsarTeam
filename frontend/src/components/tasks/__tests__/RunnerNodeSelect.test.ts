import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LanguageProvider } from '../../../contexts/LanguageContext';
import { RunnerNodeSelect } from '../RunnerNodeSelect';

test('an existing placement stays visible while nodes load and a running task cannot be retargeted', () => {
  const picker = createElement(RunnerNodeSelect, {
    value: 'server-b',
    onChange() {},
    disabled: true,
  });
  const html = renderToStaticMarkup(createElement(LanguageProvider, { children: picker }));
  assert.match(html, /<select[^>]+disabled/);
  assert.match(html, /value="server-b"[^>]*selected/);
  assert.match(html, /option value=""/);
});
