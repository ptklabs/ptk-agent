'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { overlayPaths, overlayOperation } = require('../../../src/scenario/macroOverlay.cjs');
const { executeMacroStep } = require('../../../src/scenario/scenarioWorker.cjs');
const xpath = '/html/body/div[4]/div[2]/div/button[1]/span';
const step = { type: 'click', source: {format:'zest'}, locators:[{type:'xpath',value:xpath}] };
test('only external click/scroll indexed overlay paths qualify; suffix is preserved', () => {
  assert.deepEqual(overlayPaths(step), ['/html/body/div/div/div/button[1]/span']);
  for (const change of [{source:{format:'ptk-flow'}},{type:'fill'},{locators:[{type:'css',value:xpath}]},{locators:[{type:'xpath',value:'//button'}]},{locators:[{type:'xpath',value:xpath+' | //button'}]}]) assert.deepEqual(overlayPaths({...step,...change}), []);
});
function fixture({count=1,visible=true,cdk=true,disabled=false,pointerEvents='auto'}={}) {
  const nodes = Array.from({length:count}, () => ({isConnected:true, clicks:0, scrolls:0,
    closest(selector) { return selector.startsWith('[inert]') ? null : selector.includes('cdk-overlay-pane') ? (cdk ? this : null) : this; },
    getBoundingClientRect:()=>({width:visible?20:0,height:visible?20:0}),
    getClientRects:()=>visible?[{}]:[], matches:()=>disabled,
    getAttribute:()=>null, click(){this.clicks++;}, scrollIntoView(){this.scrolls++;}
  }));
  const document = {evaluate:()=>({snapshotLength:nodes.length,snapshotItem:i=>nodes[i]})};
  const context = vm.createContext({document, XPathResult:{ORDERED_NODE_SNAPSHOT_TYPE:7}, getComputedStyle:()=>({visibility:'visible',display:'block',pointerEvents})});
  const run = args => { context.args=args; return vm.runInContext(`(${overlayOperation.toString()})(args)`,context); };
  return {nodes,run};
}
test('unique visible CDK target is selected and action is atomic with revalidation', () => {
  const {nodes,run}=fixture(); const selected=run({paths:['/x']});
  assert.equal(selected,nodes[0]); run({paths:['/x'],pinned:selected,action:'click'});
  assert.equal(selected.clicks,1);
});
for(const options of [{count:0},{count:2},{visible:false},{cdk:false},{disabled:true},{pointerEvents:'none'}]) test('reject invalid candidates '+JSON.stringify(options),()=>{
  assert.equal(fixture(options).run({paths:['/x']}),null);
});
test('replacement and newly ambiguous targets cannot receive a click',()=>{
  const {nodes,run}=fixture(); const selected=run({paths:['/x']});
  nodes.push({...selected}); assert.throws(()=>run({paths:['/x'],pinned:selected,action:'click'}));
  assert.equal(selected.clicks,0); nodes.shift();
  assert.throws(()=>run({paths:['/x'],pinned:selected,action:'click'}));
  assert.equal(nodes[0].clicks,0);
});
test('detached pinned target is rejected',()=>{
  const {nodes,run}=fixture(); nodes[0].isConnected=false;
  assert.throws(()=>run({paths:['/x'],pinned:nodes[0],action:'click'}));
});

function workerContext({exact=true,child=false}={}) {
  const calls=[];
  const handle={asElement(){return this;},async dispose(){calls.push('dispose');}};
  const frame={
    locator(value){return {first(){return this;},async count(){return exact?1:0;},async isVisible(){return exact;},async click(){calls.push(value);}};},
    async evaluateHandle(){calls.push('resolve-child');return handle;},
    async evaluate(){calls.push('action-child');}
  };
  const page={...frame,url:()=> 'http://localhost:3001/',
    async evaluateHandle(){calls.push('resolve-page');return handle;},
    async evaluate(){calls.push('action-page');}
  };
  if(child) page.locator=()=>({first(){return this;},async count(){return 1;},async isVisible(){return true;},async elementHandle(){return {async contentFrame(){return frame;}};}});
  const macro={...step,id:'probe',frameChain:child?[{locators:[{type:'css',value:'iframe'}]}]:[]};
  return {calls,macro,context:{page,config:{},macroRuntime:{targetOrigin:'http://localhost:3001',stepsById:new Map([['probe',macro]])}}};
}
test('exact locator wins without invoking overlay resolver',async()=>{
  const {calls,context}=workerContext();
  await executeMacroStep({metadata:{macroStepId:'probe'},timeoutMs:20},context);
  assert.deepEqual(calls,['xpath='+xpath]);
});
test('recorded alternate locator wins before overlay relaxation',async()=>{
  const {calls,context,macro}=workerContext();
  macro.locators.unshift({type:'xpath',value:'/missing'});
  const original=context.page.locator;
  context.page.locator=value=>value.includes('missing')?{first(){return this;},async count(){return 0;},async isVisible(){return false;}}:original(value);
  await executeMacroStep({metadata:{macroStepId:'probe'},timeoutMs:20},context);
  assert.deepEqual(calls,['xpath='+xpath]);
});
test('overlay selection and action stay in selected frame and release handle',async()=>{
  const {calls,context}=workerContext({exact:false,child:true});
  await executeMacroStep({metadata:{macroStepId:'probe'},timeoutMs:20},context);
  assert.deepEqual(calls,['resolve-child','action-child','dispose']);
});
test('failed action is not retried and releases handle',async()=>{
  const {calls,context}=workerContext({exact:false});
  context.page.evaluate=async()=>{calls.push('rejected');throw Error('changed');};
  await assert.rejects(executeMacroStep({metadata:{macroStepId:'probe'},timeoutMs:20},context),/changed/);
  assert.deepEqual(calls,['resolve-page','rejected','dispose']);
});

test('real XPath preserves suffix and only resolves CDK descendants',()=>{
  const dom=new JSDOM('<body><div class="cdk-overlay-container"><div><div class="cdk-overlay-pane"><button id="first"><span>A</span></button><button id="second"><span>B</span></button></div></div></div></body>',{runScripts:'outside-only'});
  try {
    for(const button of dom.window.document.querySelectorAll('button')) {
      button.getBoundingClientRect=()=>({width:20,height:20});
      button.getClientRects=()=>[{}];
    }
    const evaluate=args=>{dom.window.args=args;return dom.window.eval(`(${overlayOperation.toString()})(args)`);};
    const paths=overlayPaths(step);
    const first=dom.window.document.querySelector('#first');
    assert.equal(evaluate({paths}),first);
    assert.equal(evaluate({paths:paths.map(p=>p.replace('button[1]','button[2]'))}),dom.window.document.querySelector('#second'));
    first.disabled=true; assert.equal(evaluate({paths}),null); first.disabled=false;
    first.parentElement.className='ordinary-pane'; assert.equal(evaluate({paths}),null);
  } finally {dom.window.close();}
});
