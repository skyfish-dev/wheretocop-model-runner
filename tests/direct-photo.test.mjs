import test from 'node:test';
import assert from 'node:assert/strict';
import { directPhotoURL, fetchDirectPhoto, boundedPhotoBytes } from '../direct-photo.mjs';

test('seller photo URLs remain direct', () => {
  for (const src of ['https://photo.yupoo.com/seller/abcdef/small.jpg', 'https://si.geilicdn.com/photo.jpeg', 'https://i.ibb.co/photo.png']) assert.equal(directPhotoURL(src).href, src);
});
test('website images and deployment aliases cannot consume Vercel origin transfer', async () => {
  const rejected = ['https://wheretocop.vercel.app/image-proxy?url=https://photo.yupoo.com/seller/abcdef/small.jpg', 'https://www.wheretocop.xyz/api/image', 'https://wheretocop-preview.vercel.app/photo.jpg', 'https://vercel.app/a', 'https://other.example/_next/image?url=a', 'http://photo.yupoo.com/a', 'https://user:pass@photo.yupoo.com/a', 'https://custom.example/foo'];
  let n = 0;
  for (const src of rejected) await assert.rejects(fetchDirectPhoto(src, {}, {site:'https://custom.example/api/visual-index',fetchImpl:async()=>{n++;}}));
  assert.equal(n, 0);
});
test('redirects cannot jump to the proxy', async ()=> {
  let actual;
  await fetchDirectPhoto('https://photo.yupoo.com/a', {redirect:'follow',headers:{referer:'https://seller.x.yupoo.com/'}}, {fetchImpl:async(url,opts)=>{actual={url:url.href,opts}; return new Response();}});
  assert.equal(actual.opts.redirect,'error'); assert.equal(actual.opts.headers.referer,'https://seller.x.yupoo.com/');
});
test('photo download limit checks declared and actual bytes', async ()=> {
  assert.deepEqual(await boundedPhotoBytes(new Response('abc'),4),Buffer.from('abc'));
  await assert.rejects(boundedPhotoBytes(new Response('abc',{headers:{'content-length':'100'}}),4),/size limit/);
  await assert.rejects(boundedPhotoBytes(new Response('abcde'),4),/size limit/);
});

test('all image download call sites use the same protected fetch', async () => {
  const {readFile} = await import('node:fs/promises');
  const worker = await readFile(new URL('../worker.mjs', import.meta.url), 'utf8');
  const indexer = await readFile(new URL('../index-photos.mjs', import.meta.url), 'utf8');
  for (const [script, name] of [[worker,'photo'],[worker,'directPhoto'],[indexer,'load']]) {
    const code = script.split('async function '+name+'(')[1]?.split('\nasync function ')[0];
    assert.ok(code?.includes('fetchDirectPhoto('), name+' must use the guarded downloader');
    assert.doesNotMatch(code,/\bfetch\s*\(/,name+' must not bypass the protected downloader');
  }
});
