// Downloads the photo model into models/ when it is missing (the indexing workflow runs this).
// The file is pinned by its SHA-256, so a changed or incomplete download stops the build.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';

const model = JSON.parse(await readFile(new URL('./visual-model.json', import.meta.url), 'utf8'));
const target = new URL('../models/' + model.file, import.meta.url);
const matches = bytes => createHash('sha256').update(bytes).digest('hex') === model.sha256;

const present = await readFile(target).catch(() => null);
if (present && matches(present)) console.log(model.file + ' is ready');
else {
  let bytes;
  for (let attempt = 1; !bytes; attempt++) {
    try {
      const response = await fetch(model.url, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) throw Error('HTTP ' + response.status);
      const body = Buffer.from(await response.arrayBuffer());
      if (!matches(body)) throw Error('the checksum does not match');
      bytes = body;
    } catch (error) {
      if (attempt === 3) throw Error('Could not download ' + model.file + ': ' + error.message);
      await new Promise(resolve => setTimeout(resolve, 3000 * attempt));
    }
  }
  await mkdir(new URL('.', target), { recursive: true });
  await writeFile(new URL(target.href + '.part'), bytes);
  await rename(new URL(target.href + '.part'), target);
  console.log('Downloaded ' + model.file + ' (' + Math.round(bytes.length / 1e6) + ' MB)');
}
