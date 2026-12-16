import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatePageId, createOrFindPage } from '../scripts/store/page-creation.mjs';

function clients(seed, matches) {
  const server=new Map(), first={cache:new Map(),late:true,tail:Promise.resolve()}, second={cache:new Map(),late:true,tail:Promise.resolve()};
  const open=client=>{
    const run=client.tail.then(()=>createOrFindPage({seed,matches,
    read:async(id,fresh)=>{
      if(!fresh) return client.cache.get(id) ?? null;
      if(client.late) {client.late=false;return null;}
      return server.get(id) ?? null;
    },
    create:async id=>{
      await Promise.resolve();
      if(server.has(id)) throw new Error('duplicate id');
      const page={id,owner:seed,state:'active',boards:{default:{name:'Board 1'}}};
      server.set(id,page);client.cache.set(id,page);return page;
    }
  }));
    client.tail=run.then(()=>undefined,()=>undefined);
    return run;
  };
  return {server,first,second,open};
}

test('independent shared clients converge despite separate caches and delayed visibility',async()=>{
  const fixture=clients('JNLayoutPage0001',page=>page.boards?.default?.name==='Board 1');
  const [a,b]=await Promise.all([fixture.open(fixture.first),fixture.open(fixture.second)]);
  assert.equal(a.page.id,b.page.id);
  assert.equal(fixture.server.size,1);
  assert.equal(a.page.id,'JNLayoutPage0001');
  assert.equal((await fixture.open(fixture.second)).page.id,a.page.id);
});
test('independent private clients converge on one owner page',async()=>{
  const owner='OwnerA0000000001';assert.equal(owner.length,16);
  const fixture=clients(owner,page=>page.owner===owner && page.state==='active');
  const [a,b]=await Promise.all([fixture.open(fixture.first),fixture.open(fixture.second)]);
  assert.equal(a.page.id,b.page.id);assert.equal(fixture.server.size,1);
  assert.equal((await fixture.open(fixture.first)).page.id,a.page.id);
});
test('an orphaned or reassigned private page reserves its ID without being overwritten',async()=>{
  const owner='OwnerB0000000001';
  const fixture=clients(owner,page=>page.owner===owner && page.state==='active');
  const old={id:owner,owner:'Other00000000001',state:'active',boards:{default:{name:'Old'}}};
  fixture.server.set(owner,old);fixture.first.cache.set(owner,old);fixture.second.cache.set(owner,old);
  const [a,b]=await Promise.all([fixture.open(fixture.first),fixture.open(fixture.second)]);
  assert.equal(a.page.id,candidatePageId(owner,1));
  assert.equal(b.page.id,a.page.id);
  assert.equal(fixture.server.size,2);
  assert.deepEqual(fixture.server.get(owner),old);
});
