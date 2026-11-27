import test from 'node:test';
import assert from 'node:assert/strict';
import {projectTreeItems} from '../ui/src/project-tree-data.ts';
test('shared Repo occurrences keep independent tree keys and navigate to a single repo',()=>{
 const {items,root}=projectTreeItems([{id:'p1',name:'平行工作台',repoIds:['web','api']},{id:'p2',name:'另一个产品',repoIds:['api','api']},{id:'p3',name:'新产品',repoIds:[]}],[{id:'web',name:'前端'},{id:'api',name:'后端'},{id:'art',name:'鹈鹕动画'}]);
 const [a,b,empty,loose]=items[root].children!;
 assert.equal(items[a].children!.length,2);assert.equal(items[b].children!.length,1);
 const left=items[a].children![1],right=items[b].children![0];
 assert.notEqual(left,right);assert.equal(items[left].repoId,items[right].repoId);
 assert.deepEqual(items[empty].children,[]);assert.equal(items[loose].repoId,'art');
});
