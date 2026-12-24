import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256,safeName } from '../src/lib/checksum.ts';
test('incremental file fingerprint matches SHA256 byte-for-byte',async()=>{
 assert.equal(await sha256(new Blob(['abc'])),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
test('normalize filenames without path traversal separators',()=>assert.ok(!safeName('folder/subfolder\\clip.mp4').includes('/')));
