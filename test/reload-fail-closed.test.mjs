import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../bin/ag-mobile-bridge.mjs', import.meta.url), 'utf8');
const fn = source.slice(source.indexOf('async function performDetachedReload'), source.indexOf('async function cmdInstallAgent'));
const idle = {ok:true, service:'ag-mobile-bridge', inFlightCount:0, backgroundTaskCount:0};
for (const [name,health,stale,expected] of [
  ['unreachable',null,false,0],['incomplete',{ok:true},false,0],
  ['busy past deadline',{...idle,inFlightCount:1},false,0],
  ['superseded after probe',idle,true,0],['idle',idle,false,1],
]) test('idle reload: '+name, async () => {
  let now=0, calls=0, token='active';
  const run = vm.runInNewContext('('+fn.trim()+')', {
    process:{on(){},env:{}},path:{join:()=>''},Date:{now:()=>now},
    fs:{readFileSync:()=>JSON.stringify({token}),unlinkSync(){}},
    setTimeout(fn){now+=3600000;fn();},
    probeLocalHealth:async()=>{if(stale)token='new';return health;},
    reloadLaunchAgentNow:async()=>{calls++;},
  });
  await run({token,waitForIdle:true});
  assert.equal(calls,expected);
});
