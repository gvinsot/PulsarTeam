import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  loadCatalog,
  loadClipVideo,
  maxVideoBytes,
  parseCatalog,
  verifyClipBytes,
} from '../src/services/social/catalog.ts';

const [url, flag, directory, ...extra] = process.argv.slice(2);
if (!url || extra.length || (flag && (flag !== '--local' || !directory))) {
  console.error(
    'Usage: npm run social:check -- <public HTTPS catalog URL> [--local <website root>]'
  );
  process.exitCode = 1;
} else {
  try {
    const root = directory && (await realpath(directory));
    async function readAsset(value, limit) {
      const name = decodeURIComponent(new URL(value).pathname);
      const file = await realpath(resolve(root, '.' + name));
      const within = relative(root, file);
      if (isAbsolute(within) || within === '..' || within.startsWith('..' + sep))
        throw new Error('Invalid asset path');
      if ((await stat(file)).size > limit) throw new Error('Oversized asset');
      return readFile(file);
    }
    const preview = new URL(url).hostname.startsWith('qa.');
    const clips = root
      ? parseCatalog(JSON.parse((await readAsset(url, 2_000_000)).toString()), url, preview)
      : await loadCatalog(url, preview);
    for (const clip of clips) {
      let size;
      if (root) {
        const bytes = await readAsset(clip.videoUrl, maxVideoBytes);
        verifyClipBytes(clip, bytes);
        size = bytes.length;
      } else {
        size = (await loadClipVideo(clip)).size;
      }
      console.log('%s  %d bytes  SHA-256 OK', clip.id, size);
    }
    console.log('%d clips verified', clips.length);
  } catch {
    console.error(
      'Could not verify the catalog. Check HTTPS access, same-origin URLs, metadata and MP4 checksums.'
    );
    process.exitCode = 1;
  }
}
