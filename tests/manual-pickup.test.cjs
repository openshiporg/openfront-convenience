// Offline only: load the pinned TypeScript, not the checkout. No environment or provider I/O.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.join(__dirname, process.argv[2] || '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const M = 'features/keystone/mutations/';
const U = 'features/keystone/utils/';
const token = 'a'.repeat(64);
const cartId = 'basket-00001';
const input = {cartId, token, lineId:'line1', quantity:0, paymentId:'pi_offline'};
function evidence(status,overrides={}){
  return {status,amount:350,currencyCode:'USD',data:{status,id:'pi_offline',amount:350,currency:'usd',
    amount_received:status==='succeeded'?350:0,amount_capturable:0,...overrides}};
}
const attempt = {providerId:'shop-provider', paymentId:'pi_offline', currencyCode:'USD', revision:'r1', amountCents:350};
function provider(key) {
  return {id:attempt.providerId,businessId:'shop',code:'pickup',status:'active',adapterKey:key,
    ...Object.fromEntries(['createPayment','capturePayment','refundPayment','getPaymentStatus','generatePaymentLink','handleWebhook'].map(op=>[op+'Function',key]))};
}
function shop(key, replies) {
  const row = provider(key);
  const cart = {id:cartId,source:'storefront',status:'open',businessId:'shop',customerId:null,
    expiresAt:new Date(Date.now()+60000),metadata:{pickupPayment:{...attempt},other:'keep'}};
  const calls = [];
  const db = {paymentProvider:{findFirst:async()=>row,findUnique:async()=>row,
    update:async({data})=>{calls.push('configure');return Object.assign(row,data)}},
    cart:{findUnique:async()=>cart,updateMany:async({where,data})=>{
      if(where.status!==cart.status || where.id!==cartId || where.metadata.equals!==cart.metadata || replies?.blockWrite)return {count:0};
      calls.push('edit'); Object.assign(cart,data); return {count:1};
    },update:async({data})=>{calls.push('edit');return Object.assign(cart,data)}},
    $transaction:async()=>{calls.push('transaction');throw Error('unexpected order or cart transaction')}};
  const ctx = {prisma:db};
  const cache = new Map();
  const stubs = {
    'next/headers':{cookies:async()=>({})}, 'next/cache':{revalidatePath:()=>{}},'next/navigation':{redirect:to=>{throw Error(to)}},
    '@/features/dashboard/lib/keystoneClient':{keystoneClient:async()=>{calls.push('request');return {success:false,error:replies.shift()}}},
    '@/features/dashboard/lib/authFlow':{},'./lib/password-rules':{},'./lib/data':{},'./lib/auth-errors':{},'./lib/reorder':{},
    './lib/basket-cookies':{readBasket:()=>({cartId,token}),writeBasket:()=>calls.push('write')},
    './operationRunner':{runIdempotentOperation:({execute})=>execute(db)},
    './stripe':{getPaymentStatusFunction:async()=>{calls.push('status');return replies.shift()},
      cancelPaymentFunction:async()=>{calls.push('cancel');return replies.shift()},
      // A missing capture port must not mask dispatch in a negative test.
      capturePaymentFunction:async()=>{calls.push('capture');return {status:'processing'}}},
    stripe:{}, graphql:{GraphQLError:Error}, '@prisma/client':{Prisma:{TransactionIsolationLevel:{Serializable:'Serializable'}}}, '../access':{},
    '../lib/money':{}, '../lib/quantity':{}, '../lib/transitionPolicy':{}, '../lib/retailPricing':{},
    '../lib/settlementPeriodPolicy':{}, '../lib/sourceSetDigest':{}, './inventoryPosting':{},
    '../../storefront/lib/storefront-settings':{}, '../../storefront/lib/pickup-slots':{}, './publicStorefrontProjection':{},
  };
  function load(file) {
    if(cache.has(file)) return cache.get(file);
    const out = {}; cache.set(file,out);
    const compiled=ts.transpileModule(read(file),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}});
    const local = spec=>{
      if(spec==='node:crypto') return require(spec);
      if(Object.hasOwn(stubs,spec)) return stubs[spec];
      if(!spec.startsWith('.')) throw Error('Unexpected dependency '+spec);
      const name=path.join(path.dirname(file),spec);
      return load(fs.existsSync(path.join(root,name+'.ts'))?name+'.ts':name+'/index.ts');
    };
    vm.runInNewContext(compiled.outputText,{exports:out,require:local,process:{env:{}},Buffer,URL,Headers,console},{filename:file});
    return out;
  }
  const storefront=load(M+'storefrontOperations.ts');
  cart.guestTokenDigest=storefront.digest(token);
  return {row,cart,calls,load,settle:()=>load(M+'pickupOperations.ts').settleStorefrontPickup(null,{input},ctx),edit:()=>storefront.updateStorefrontBasket(null,{input},ctx),
    release:()=>load(M+'pickupOperations.ts').releasePickupPaymentForEdit(ctx,cartId,token),
    configure:(adapterKey,activate=true)=>load(M+'paymentOperations.ts').configurePaymentProvider(null,{input:{businessId:'shop',name:'Shop',code:'pickup',adapterKey,activate,idempotencyKey:'change'}},ctx)};
}

test('manager cannot convert a pending pickup provider to manual by reusing its code',async()=>{
  const s=shop('stripe');
  const result=await s.configure('manual').catch(e=>e.message);
  if(result.status==='active') console.log('baseline: '+result.status+' -> '+await s.edit().catch(e=>e.message));
  assert.match(String(result),/not supported|not registered/);
  await assert.rejects(s.configure(' manual ',false),/not supported|not registered/);
  assert.equal(s.row.adapterKey,'stripe'); assert.deepEqual(s.calls,[]);
});
test('legacy manual attempt: editing a line reports unresolved, never paid, no metadata loss',async()=>{
  const s=shop('manual');
  await assert.rejects(s.edit(),/could not be confirmed|could not be verified/);
  assert.deepEqual(s.calls,[]); assert.deepEqual(s.cart.metadata.pickupPayment,attempt);
});
test('legacy selectors cannot dispatch any successful operation',async()=>{
  const s=shop('manual'), adapter=s.load(U+'paymentProviderAdapter.ts');
  for(const name of ['createPayment','capturePayment','refundPayment','getPaymentStatus','generatePaymentLink','handleWebhook','cancelPayment']){
    await assert.rejects(adapter[name]({provider:s.row,event:{type:'unused'},amount:350,currency:'USD',paymentId:'unused'}),/not configured|not supported|Unknown registered|could not be verified/,name);
  }
});
test('configuration and provider chooser remove only the unsupported option',()=>{
  const s=shop('manual');
  assert.equal(s.load(U+'paymentProviderConfig.ts').isPaymentProviderConfigured('manual'),false);
  assert.equal(s.load(U+'paymentProviderAdapter.ts').isSharedPaymentProvider(s.row),false);
  const page=read('features/platform/payments/PaymentsPage.tsx');
  assert.doesNotMatch(page,/value: "manual"|Manual \(pay at pickup\)/);
  for(const name of ['stripe','paypal','hmac_json_v1','manual_external']) assert.ok(page.includes('value: "'+name+'"'));
});
test('standalone terminal unchanged and Stripe activation without configuration still fails',async()=>{
  const s=shop('manual_external');
  assert.equal((await s.configure('manual_external')).status,'active');
  const a=s.load(U+'paymentProviderAdapter.ts').getPaymentProviderAdapter('manual_external');
  assert.equal(a.validateExternalConfirmation({providerPaymentId:'receipt',currencyCode:'usd',amountCents:350,authorityProof:''}).currencyCode,'USD');
  await assert.rejects(s.configure('stripe'),/not configured/);
});
test('processing, missing, and ambiguous cancellation do not retire an attempt',async()=>{
  for(const states of [['processing'],['unknown'],['requires_payment_method','processing'],['requires_action','succeeded'],['requires_confirmation',undefined]]){
    const s=shop('stripe',states.map(status=>({status})));
    await assert.rejects(s.release(),/processing|could not be confirmed|could not be verified|already been paid|unresolved/i);
    assert.deepEqual(s.cart.metadata.pickupPayment,attempt);
    assert.ok(!s.calls.includes('edit'));
    if(states.length===1)assert.deepEqual(s.calls,['status']);
  }
});
test('paid stays locked; only confirmed cancellation retires the intent',async()=>{
  const paid=shop('stripe',[evidence('succeeded')]);
  await assert.rejects(paid.release(),/already been paid/); assert.deepEqual(paid.calls,['status']);
  for(const states of [['canceled'],['requires_payment_method','cancelled']]){
    const s=shop('stripe',states.map(status=>evidence(status))); await s.release();
    assert.equal(s.cart.metadata.pickupRetired,attempt.paymentId);assert.equal(s.cart.metadata.other,'keep');
    assert.ok(!s.cart.metadata.pickupPayment);
  }
});
test('do not replace an existing Stripe provider with a terminal under its original code',async()=>{
  const s=shop('stripe');
  await assert.rejects(s.configure('manual_external'),/another adapter/);
  assert.deepEqual(s.calls,[]);
});
test('a changed payment during cancellation is not cleared',async()=>{
  const replies=[evidence('canceled')]; replies.blockWrite=true;
  const s=shop('stripe',replies);
  await assert.rejects(s.release(),/could not be verified/);
  assert.deepEqual(s.cart.metadata.pickupPayment,attempt);
});
test('unknown settlement is not unpaid; processing and explicit failure are distinct',async()=>{
  await assert.rejects(shop('stripe',[{}]).settle(),/could not be verified/);
  await assert.rejects(shop('manual').settle(),/could not be verified/);
  assert.equal((await shop('stripe',[{status:'processing'}]).settle()).state,'processing');
  assert.equal((await shop('stripe',[evidence('requires_payment_method')]).settle()).state,'unpaid');
});
test('both storefront forms retain proof on unresolved payment; only unavailable baskets restart',async()=>{
  const form = new FormData(); form.set('variantId','item');form.set('quantity','1');
  for(const message of ['Payment could not be verified','Unable to complete the request. Please try again.','Basket unavailable']){
    for(const name of ['setBasketQuantity','changeBasket']){
      const s=shop('stripe',[message,'refused']);
      const call=s.load('features/storefront/actions.ts')[name](form);
      if(name==='changeBasket') await assert.rejects(call,/basket/); else assert.equal((await call).ok,false);
      assert.deepEqual(s.calls,message==='Basket unavailable'?['request','request']:['request']);
    }
  }
});
test('pickup availability requires exactly one matching active Stripe adapter',async()=>{
  const s=shop('stripe');
  s.load(U+'paymentProviderConfig.ts').isPaymentProviderConfigured=()=>true;
  const store={id:'store',businessId:'shop',status:'active',currencyCode:'USD'};
  for(const [rows,eligible] of [[[s.row],true],[[s.row,s.row],false],[[{...s.row,adapterKey:'manual'}],false],[[{...s.row,getPaymentStatusFunction:'manual'}],false]]){
    const prisma={business:{findMany:async()=>[{id:'shop',storefrontStore:store}]},product:{findMany:async()=>[],count:async()=>0},
      productCategory:{findMany:async()=>[]},paymentProvider:{findFirst:async()=>rows[0],findMany:async()=>rows}};
    const data=await s.load(M+'storefrontOperations.ts').storefrontCatalog(null,{}, {prisma});
    assert.equal(data.onlinePickup,eligible);
  }
});
test('manager can restore only the original Stripe path on a legacy manual code',async()=>{
  const s=shop('manual',[{status:'processing'}]);
  await assert.rejects(s.configure('stripe'),/not configured/);
  s.load(U+'paymentProviderConfig.ts').isPaymentProviderConfigured=()=>true;
  await assert.rejects(s.configure('manual_external'),/another adapter/);
  await assert.rejects(s.configure('paypal'),/another adapter/);
  assert.equal((await s.configure('stripe')).status,'active');
  assert.equal(s.row.id,attempt.providerId);
  assert.equal(s.row.refundPaymentFunction,'stripe');
  assert.equal((await s.settle()).state,'processing');
});
test('disabled provider defers to staff without cancelling or discarding the proof',async()=>{
  const s=shop('stripe'); s.row.status='configured';
  await assert.rejects(s.release(),/could not be verified/); assert.deepEqual(s.calls,[]);
});
test('expired stepper with variant and line can start fresh; payment refusals never do',async()=>{
  const form=new FormData(); form.set('lineId','line1');form.set('variantId','item');form.set('quantity','2');
  const stale=shop('stripe',['Basket unavailable','fail']);
  await stale.load('features/storefront/actions.ts').setBasketQuantity(form);
  assert.deepEqual(stale.calls,['request','request']);
  for(const [error,code,text] of [
    ['This basket has already been paid; it cannot be changed','paid','already been paid'],
    ['Payment is processing. Wait for confirmation before editing this basket.','processing','processing'],
    ['Payment could not be verified. Contact the store before trying another payment.','unresolved','could not be verified'],
  ]){
    const s=shop('stripe',[error,error,error]); const actions=s.load('features/storefront/actions.ts');
    const result=await actions.setBasketQuantity(form);assert.ok(!result.ok && result.message.includes(text));
    await assert.rejects(actions.changeBasket(form),new RegExp('error='+code));
    await assert.rejects(actions.removeBasketLine(form),new RegExp('error='+code));
    assert.deepEqual(s.calls,['request','request','request']);
  }
});
test('restricted goods remain in-store only',()=>{
  const policy=shop('stripe').load('features/keystone/lib/pickupPolicy.ts');
  assert.throws(()=>policy.assertPickupEligible([{variant:{status:'active',product:{status:'active',regulatedSaleType:'none',minimumAge:21}}}]),/only be bought in store/);
});
test('a replay execution exception is not a sequence conflict',async()=>{
  const replay=shop('stripe').load('features/keystone/lib/offlineReplaySavepoint.ts');
  const commands=[];
  await assert.rejects(replay.runOfflineOperationSavepoint({transaction:{$executeRawUnsafe:async sql=>commands.push(sql)},index:1,sequence:2,execute:async()=>{throw Error('rejected')}}),/batch was not acknowledged/);
  assert.ok(commands[1].startsWith('ROLLBACK TO SAVEPOINT'));
  assert.match(read(M+'offlineOperations.ts'),/outcome = "conflict";\s+errorCode = "sequence_blocked_by_conflict"/);
});

test('295 success is observed without posting or sending mail',async()=>{
  const s=shop('stripe',[evidence('succeeded')]);const reply=await s.settle();
  assert.equal(reply.received,true);assert.equal(reply.state,'processing');assert.deepEqual(s.calls,['status']);
});
test('295 mismatched evidence cannot authorize retry, retirement or payment',async()=>{
  for(const status of ['requires_payment_method','canceled','succeeded'])for(const delta of [
    {amount:351},{amount_received:1},{amount_capturable:1},{id:'pi_foreign'},{currency:'eur'},{status:'processing'},{amount_received:undefined}]){
    const s=shop('stripe',[evidence(status,delta),evidence(status,delta)]);
    await assert.rejects(s.settle(),/verified/);await assert.rejects(s.release(),/verified/);
    assert.deepEqual(s.calls,['status','status']);assert.deepEqual(s.cart.metadata.pickupPayment,attempt);
  }
});
test('295 explicit post-confirmation settlement never captures an authorization',async()=>{
  const s=shop('stripe',[evidence('requires_capture',{amount_capturable:350}),{status:'processing'}]);
  input.observeOnly=false;
  try{assert.equal((await s.settle()).state,'processing');assert.deepEqual(s.calls,['status'])}finally{delete input.observeOnly}
});
// Exercise the registered Stripe adapter itself, substituting only the SDK boundary.
test('295 last retrieval and cancellation reply must both match; no cancellation of authorizations',async()=>{
  const events=[];let last,reply;
  class Client { paymentIntents={retrieve:async()=>{events.push('read');return last},cancel:async()=>{events.push('cancel');return reply}} }
  const out={};const code=ts.transpileModule(read('features/integrations/payment/stripe.ts'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  vm.runInNewContext(code,{exports:out,process:{env:{STRIPE_SECRET_KEY:'offline'}},require:name=>{assert.equal(name,'stripe');return {default:Client}}});
  const s=shop('stripe');
  // Exercise payload projection too, not only the final SDK adapter.
  const adapter=s.load(U+'paymentProviderAdapter.ts');
  const registry=s.load('features/integrations/payment/index.ts').paymentProviderAdapters;
  registry.stripe=async()=>out;
  const cancel=()=>adapter.cancelPayment({provider:s.row,paymentId:attempt.paymentId,pickup:attempt,idempotencyKey:'cancel-test'});
  const ready=evidence('requires_payment_method').data,terminal=evidence('canceled').data;
  for(const delta of [{status:'processing'},{status:'requires_capture'},{status:'requires_action'},{status:'requires_confirmation'},
    {status:'succeeded'},{status:undefined},{amount:900},{currency:'eur'},{id:'pi_other'},{amount_received:1},{amount_capturable:1},{amount_capturable:undefined}]){
    events.length=0;last={...ready,...delta};reply=terminal;await assert.rejects(cancel());assert.deepEqual(events,['read']);
    events.length=0;last=ready;reply={...terminal,...delta};await assert.rejects(cancel());assert.deepEqual(events,['read','cancel']);
  }
  events.length=0;last=ready;reply=terminal;assert.equal((await cancel()).status,'cancelled');assert.deepEqual(events,['read','cancel']);
  events.length=0;last=terminal;assert.equal((await cancel()).status,'cancelled');assert.deepEqual(events,['read']);
});

test('295 background reconciliation never captures an authorization',async()=>{
  const s=shop('stripe',[evidence('requires_capture',{amount_capturable:350}),{status:'processing'}]);
  await s.load(M+'pickupOperations.ts').reconcileOpenPickupPayments({prisma:{
    cart:{findMany:async()=>[s.cart]},paymentProvider:{findFirst:async()=>s.row},
    $transaction:async()=>{s.calls.push('post');throw Error('unexpected')},
  }});
  assert.deepEqual(s.calls,['status']);
});
