import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LanguageProvider } from '../../../contexts/LanguageContext';
import { RunnerHardwareSelect } from '../RunnerHardwareSelect';

function render(props: Omit<Parameters<typeof RunnerHardwareSelect>[0], 'onChange'>) {
  return renderToStaticMarkup(
    createElement(LanguageProvider, {
      children: createElement(RunnerHardwareSelect, { ...props, onChange() {} }),
    })
  );
}
test('offers every hardware type without requiring an online pool', () => {
  const html = render({ value: { cpu: 'intel-x64', gpu: 'nvidia' } });
  for (const id of ['amd-x64', 'intel-x64', 'arm64', 'apple-silicon', 'none', 'rocm', 'nvidia'])
    assert.ok(html.includes(`value="${id}"`));
  assert.match(html, /value="nvidia" selected/);
  assert.doesNotMatch(html, /<select[^>]*disabled/);
});
test('locks the Apple GPU and preserves legacy task placement', () => {
  const html = render({ value: { cpu: 'apple-silicon', gpu: 'apple-silicon' } });
  assert.equal(html.match(/<select[^>]*disabled/g)?.length, 1);
  assert.equal(html.match(/value="apple-silicon" selected/g)?.length, 2);
  assert.match(render({ value: null, legacyNode: 'server-x' }), /server-x/);
  assert.equal(
    render({ value: { cpu: 'amd-x64', gpu: 'rocm' }, disabled: true }).match(
      /<select[^>]*disabled/g
    )?.length,
    2
  );
});
