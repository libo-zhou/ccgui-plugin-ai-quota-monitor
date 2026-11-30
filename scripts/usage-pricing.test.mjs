import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { loadPricing, estimateCost, formatCost, parseCatalog, resolvePrice } = require('./usage-pricing.cjs');
const snapshot = require('./pricing-snapshot.json');
const pricing = { models: snapshot.models };
const estimate = (model, values = {}) => estimateCost(pricing, { model, input: 1000, output: 100, cache: 500, ...values });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
const catalog = (input = 11) => ({
  openai: { models: { 'gpt-6-astra': { cost: { input, output: 51, cache_read: 1, cache_write: 13 } } } },
  anthropic: { models: { 'claude-sonnet-5-5': { cost: { input: 2, output: 10, cache_read: .1, cache_write: 2.5 } } } },
});
function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-pricing-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return { homeDir, nowMs: Date.parse('2026-11-29T12:00:00Z') };
}

test('官方标准价回归：最新 Codex / Claude Code 的输入、输出和缓存读写', () => {
  const rates = {
    'gpt-6.2-astra': [8,40,.4,10], 'gpt-6.2-sol': [2,10,.1,2.5], 'gpt-6-astra': [10,50,1,12.5],
    'gpt-6.1-sol': [2,10,.1,2.5], 'gpt-6.1-terra': [1,5,.05,1.25], 'gpt-6-luna': [.1,.5,.01,.125],
    'gpt-6-sol': [2,10,.2,2.5], 'gpt-5.6-sol': [4,20,.4,5], 'gpt-5.6-terra': [2,12,.2,2.5],
    'gpt-5.6-luna': [.2,1.2,.02,.25], 'gpt-5.5': [5,30,.5], 'gpt-5.4': [2.5,15,.25],
    'gpt-5.4-mini': [.75,4.5,.075], 'gpt-5.4-nano': [.2,1.25,.02], 'gpt-5.3-codex': [1.75,14,.175],
    'claude-fable-5-2': [8,40,.2,10], 'claude-mythos-5-2': [8,40,.2,10],
    'claude-fable-5-1': [10,50,.25,12.5], 'claude-mythos-5-1': [10,50,.25,12.5],
    'claude-fable-5': [10,50,1,12.5], 'claude-mythos-5': [10,50,1,12.5],
    'claude-opus-5-5': [4,20,.2,5], 'claude-opus-5': [5,25,.5,6.25],
    'claude-opus-4-8': [5,25,.5,6.25], 'claude-opus-4-7': [5,25,.5,6.25],
    'claude-opus-4-6': [5,25,.5,6.25], 'claude-opus-4-5': [5,25,.5,6.25],
    'claude-sonnet-5-5': [2,10,.1,2.5], 'claude-sonnet-5': [2,10,.2,2.5],
    'claude-sonnet-4-6': [3,15,.3,3.75], 'claude-sonnet-4-5': [3,15,.3,3.75],
    'claude-haiku-5-5': [.1,.5,.01,.125], 'claude-haiku-4-5': [1,5,.1,1.25],
  };
  for (const [model, [input,output,read,write]] of Object.entries(rates)) {
    const cost = resolvePrice(pricing, model).cost;
    assert.deepEqual([cost.input, cost.output, cost.cache_read, cost.cache_write], [input, output, read, write], model);
    close(estimate(model), (1000*input + 100*output + 500*read)/1e6);
    if (write !== undefined) close(estimate(model, {cacheWrite: 400}), (600*input+100*output+500*read+400*write)/1e6);
  }
});

test('修复原截图两种模型的基础价格，不将累计用量误当单次长上下文', () => {
  const astra = estimate('gpt-6-astra', {input:18799827, output:739258, cache:104731008, aggregated:true});
  const sol = estimate('gpt-6.1-sol', {input:174007, output:3574, cache:71296, aggregated:true});
  close(astra, 329.692178); close(sol, .3908836); close(astra+sol, 330.0830616);
});

test('缓存 TTL、长上下文边界和明确记录的速度档位分别计价', () => {
  close(estimate('claude-opus-5-5', {cacheWrite:400,cacheWriteLong:100}), (600*4+100*20+500*.2+300*5+100*8)/1e6);
  close(estimate('gpt-6-astra', {cacheWrite:400,cacheWriteLong:100}), (600*10+100*50+500+300*12.5+100*25)/1e6);
  close(estimate('gpt-6-astra', {input:271500}), (271500*10+100*50+500)/1e6);
  close(estimate('gpt-6-astra', {input:271501}), (271501*20+100*75+500*2)/1e6);
  close(estimate('claude-haiku-5-5', {input:99501}), (99501*.5+100*2.5+500*.05)/1e6);
  close(estimate('gpt-6-astra', {serviceTier:'priority'}), estimate('gpt-6-astra')*2);
  close(estimate('gpt-6-astra', {serviceTier:'flex'}), estimate('gpt-6-astra')*.5);
  close(estimate('claude-opus-5-5', {serviceTier:'fast',inferenceGeo:'us'}), estimate('claude-opus-5-5')*2*1.1);
  assert.equal(estimate('gpt-6-astra', {serviceTier:'future-mode'}), null);
});

test('模型别名可解析；未知、缺失缓存价格不能伪造费用；零价有效', () => {
  close(estimate('router/gpt-6-astra-2026-10-01'), estimate('gpt-6-astra'));
  close(estimate('anthropic/claude-opus-5-5'), estimate('claude-opus-5-5'));
  assert.equal(estimate('unknown-model'), null);
  assert.equal(estimate('gpt-5.5-pro'), null); // No cache price is published.
  const free = {models:parseCatalog({...catalog(), openai:{models:{free:{cost:{input:0,output:0,cache_read:0}}}}})};
  assert.equal(estimateCost(free,{model:'free',input:100,output:100,cache:100}),0);
  assert.equal(formatCost(0,100,0),'未定价'); assert.equal(formatCost(2,100,10),'≥$2.00');
  assert.equal(formatCost(0,0,100),'$0.00');
  assert.throws(() => parseCatalog({error:'blocked'}));
});

test('同名模型出现在多家供应商时按目录顺序取第一个价格', () => {
  const duplicate = { models: parseCatalog({
    openai: { models: { same: { cost: { input: 1, output: 2, cache_read: .1 } } } },
    anthropic: { models: { same: { cost: { input: 3, output: 4, cache_read: .2 } } } },
  }) };
  assert.equal(resolvePrice(duplicate, 'same').cost.input, 1);
  assert.equal(resolvePrice(duplicate, 'router/same').cost.input, 1);
});

test('自动同步缓存24小时，手动刷新立即更新，失败保留上次有效价格', async t => {
  const options = fixture(t); let calls = 0;
  const fetchPrices = async () => {calls++;return catalog(calls+10);};
  let result = await loadPricing({...options,fetchPrices});
  assert.equal(result.info.source,'models.dev'); assert.equal(resolvePrice(result,'gpt-6-astra').cost.input,11);
  result = await loadPricing({...options,nowMs:options.nowMs+1000,fetchPrices});
  assert.equal(calls,1); assert.equal(result.info.fetchedAt,options.nowMs);
  result = await loadPricing({...options,nowMs:options.nowMs+2000,forcePricing:true,fetchPrices});
  assert.equal(calls,2); assert.equal(resolvePrice(result,'gpt-6-astra').cost.input,12);
  result = await loadPricing({...options,nowMs:options.nowMs+2000+86400000,fetchPrices});
  assert.equal(calls,3); assert.equal(resolvePrice(result,'gpt-6-astra').cost.input,13);
  result = await loadPricing({...options,nowMs:options.nowMs+2000+86400000,forcePricing:true,fetchPrices:async()=>({error:'offline'})});
  assert.equal(result.info.syncFailed,true); assert.equal(resolvePrice(result,'gpt-6-astra').cost.input,13);
});

test('首次离线或缓存损坏时仍可用核验价格，并如实标识同步失败', async t => {
  const options = fixture(t), fetchPrices = async () => {throw new Error('offline');};
  const file = path.join(options.homeDir,'.ccgui-next/plugin-data/ai-quota-monitor/pricing-v1.json');
  fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,'invalid');
  const result = await loadPricing({...options,fetchPrices});
  assert.equal(result.info.source,'bundled-official-snapshot'); assert.equal(result.info.syncFailed,true);
  assert.equal(resolvePrice(result,'gpt-6-astra').cost.input,10);
  assert.equal(result.info.fetchedAt,null);
});
