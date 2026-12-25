import { REDACTED, redactSecrets } from '../../secretFilter.js';

// A single newline in a Markdown paragraph renders as a space. Keep the
// progress label separate from prose on either side, including after reload.
export function toolProgress(success: boolean, label: string): string {
  return `\n\n${success ? '✓' : '✗'} ${label}\n\n`;
}

function displayUrl(value: string): string {
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol)) return '';
  url.username = '';
  url.password = '';
  url.hash = '';
  // Check decoded names too, including signed download URLs.
  for (const name of new Set(url.searchParams.keys())) {
    if (/(?:^|[-_])(?:key|sig|signature|token|password|secret|credential|auth|code)$/i.test(name)) {
      url.searchParams.set(name, REDACTED);
    }
  }
  return redactSecrets(url.href);
}

function displayList(value: unknown, format: (item: string) => string): string {
  const items = Array.isArray(value) ? value : [value];
  const labels = items
    .slice(0, 5)
    .flatMap(item => (typeof item === 'string' && item.trim() ? [format(item)] : []));
  if (items.length > 5) labels.push('…');
  return labels.filter(Boolean).join(', ');
}

function displayPath(path: string): string {
  return redactSecrets(path).replace(/[\r\n\t]+/g, ' ');
}

// Only expose target fields. The rest of the arguments can contain file
// contents, form values, request headers and credentials.
export function mcpToolTarget(serverId: string, tool: string, args: unknown): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  const input = args as Record<string, unknown>;
  let urls: string;
  if (serverId === 'mcp-browser' && tool === 'search_web' && typeof input.query === 'string') {
    // Match quote_plus in mcp-browser/src/server.py. Scrub before encoding.
    const query = new URLSearchParams({ q: redactSecrets(input.query) })
      .toString()
      .replaceAll('*', '%2A')
      .replaceAll('%7E', '~');
    urls = `https://html.duckduckgo.com/html/?${query}`;
  } else {
    urls = displayList(input.urls ?? input.url ?? input.source_url ?? input.sourceUrl, displayUrl);
  }

  const source = displayList(
    input.paths ??
      input.path ??
      input.filePath ??
      input.file_path ??
      input.input_path ??
      input.inputPath ??
      input.filename,
    displayPath
  );
  const destination = displayList(input.output_path ?? input.outputPath, displayPath);
  const paths = [source, destination].filter(Boolean).join(' → ');
  const text = [urls, paths].filter(Boolean).join(', ');
  return text.length > 512 ? text.slice(0, 511) + '…' : text;
}
