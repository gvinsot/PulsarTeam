import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'postcss';

test('the document tracks the visible viewport without locking long pages', () => {
  const css = parse(readFileSync(new URL('../index.css', import.meta.url), 'utf8'));
  const body = new Map<string, string>();
  css.walkRules('body', rule => {
    rule.walkDecls(decl => {
      body.set(decl.prop, decl.value);
    });
  });

  // The dashboard is 100dvh tall. A 100vh minimum leaves a second scroll
  // range equal to the mobile browser chrome when the toolbar is visible.
  assert.equal(body.get('min-height'), '100dvh');
  assert.doesNotMatch(body.get('overflow-y') ?? body.get('overflow') ?? '', /hidden|clip/);
});
