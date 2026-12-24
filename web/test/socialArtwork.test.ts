import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quoteCardSvg, thumbnailSvg, wrap, xml } from '../src/lib/socialArtwork.ts';
test('XML-escape untrusted copy and do not generate executable markup',()=>{
 assert.equal(xml('<script>&"'),'&lt;script&gt;&amp;&quot;');
 const svg=thumbnailSvg('Roads <script>alert(1)</script>','News & Now','Morning');
 assert.ok(!svg.includes('<script>'));
 assert.ok(svg.includes('&lt;script&gt;'));
});
test('quote card includes actual approved quote, attribution, source and genuine time',()=>{
 const svg=quoteCardSvg({ref_key:'E1',quote:'The road is closed.',speaker:'A. Guest',source_title:'Original interview',source_show:'Breakfast',source_brand:'Radio',start_ms:3700000,end_ms:3706000,aired_on:'2026-12-20'},'TV','News');
 assert.ok(svg.includes('The road is closed.'));
 assert.ok(svg.includes('A. Guest')&&svg.includes('Radio')&&svg.includes('Breakfast')&&svg.includes('01:01:40'));
 assert.ok(svg.includes('width="1080" height="1080"'));
});
test('long tokens wrap without dropping characters',()=>assert.equal(wrap('abcdefghijk',4).join(''),'abcdefghijk'));
