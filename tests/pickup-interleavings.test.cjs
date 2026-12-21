// Deterministic call-order tests. Real mutations and money/eligibility rules;
// isolated snapshots and scheduling gates, not a PostgreSQL lock or provider test.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.join(__dirname,process.argv[2] || '..');
const modules = new Map();
const clone = structuredClone;
function gate() {
  let signal, resume;
  const entered = new Promise(r=>{ signal=r });
  const wait = new Promise(r=>{ resume=r });
  return {entered,resume,pause:async()=>{signal();await wait}};
}
function fixture() {
  const cartId='basket-00001', token='a'.repeat(64);
  const store={id:'s',businessId:'b',status:'active',currencyCode:'USD'};
  const provider={id:'p',adapterKey:'stripe',status:'active',createPaymentFunction:'stripe',capturePaymentFunction:'stripe',getPaymentStatusFunction:'stripe'};
  const product={status:'active',regulatedSaleType:'none',minimumAge:null};
  const lines=[1,2].map(i=>({id:'l'+i,variantId:'v'+i,quantity:'1.0000',titleSnapshot:'Item',variantTitleSnapshot:'Each',unitPriceCents:100,subtotalCents:100,taxCents:0,totalCents:100,variant:{status:'active',defaultPriceCents:100,sellBy:'unit',product}}));
  const cart={id:cartId,storeId:'s',businessId:'b',cartNumber:'order',source:'storefront',customerId:null,status:'open',currencyCode:'USD',subtotalCents:200,taxCents:0,totalCents:200,expiresAt:new Date(Date.now()+60000),metadata:{memo:'keep'}};
  const hooks={}, locks=[], calls=[];
  let active=false, sweep, last=Promise.resolve();
  const db={
    $transaction:async run=>{
      if(hooks.beforeTransaction) {const before=hooks.beforeTransaction;delete hooks.beforeTransaction;before()}
      const prior=last;let unlock;last=new Promise(r=>{unlock=r});await prior;
      active=true;const before=clone({cart,lines});
      try{return await run(db)}catch(e){Object.assign(cart,before.cart);lines.splice(0,lines.length,...before.lines);throw e}
      finally{active=false;unlock()}
    },
    $queryRaw:async q=>{assert.ok(active);locks.push(q)},
    business:{findMany:async()=>[{id:'b',storefrontStore:store}]},
    paymentProvider:{findMany:async()=>[clone(provider)],findFirst:async()=>clone(provider)},
    cart:{findUnique:async({select}={})=>{
        const row={...clone(cart),lines:clone(lines)};
        if(!select?.lines)return row;
        const project=(item,fields)=>Object.fromEntries(Object.keys(fields).map(key=>[key,item[key]]));
        return {...project(row,select),lines:row.lines.map(line=>project(line,select.lines.select))};
      },
      update:async({data})=>{
        if(data.metadata?.receiptEmail && !data.metadata.pickupPayment && hooks.receipt) await hooks.receipt.pause();
        Object.assign(cart,clone(data));return clone(cart);
      },
      updateMany:async({where,data})=>{if(data.status==='abandoned'){sweep=where;return {count:0}}
        if(where.status!==cart.status || JSON.stringify(where.metadata.equals)!==JSON.stringify(cart.metadata))return {count:0};
        Object.assign(cart,clone(data));return {count:1};}},
    cartLine:{findMany:async()=>clone(lines),findFirst:async({where})=>clone(lines.find(l=>l.id===where.id)),
      update:async({where,data})=>Object.assign(lines.find(l=>l.id===where.id),data),
      delete:async({where})=>lines.splice(lines.findIndex(l=>l.id===where.id),1),
      aggregate:async()=>{const total=lines.reduce((a,l)=>a+l.totalCents,0);return {_sum:{totalCents:total,subtotalCents:lines.reduce((a,l)=>a+l.subtotalCents,0),taxCents:lines.reduce((a,l)=>a+l.taxCents,0)}}}},
  };
  const deps = {
    '@prisma/client':{Prisma:{sql:parts=>parts.join('?'),DbNull:'db-null'}},graphql:{GraphQLError:Error},
    '../utils/paymentProviderConfig':{isPaymentProviderConfigured:()=>true,getPublicPaymentProviderConfig:()=>({publishableKey:'offline'})},
    '../utils/paymentProviderAdapter':{
      createPayment:async({idempotencyKey})=>{assert.equal(active,false);calls.push(idempotencyKey);const n=calls.length;
        if(n===1 && hooks.create)await hooks.create.pause();const id='pi_'+(hooks.ids?.[n-1]||'one');
        return {paymentIntentId:id,clientSecret:id+'_secret_offline'}},
      getPaymentStatus:async({paymentId})=>{
        assert.equal(active,false);const status=hooks.status||'requires_payment_method',amount=cart.totalCents;
        return {status,amount,currencyCode:'USD',data:{id:hooks.observedId||paymentId,status,amount,currency:'usd',
          client_secret:paymentId+'_secret_offline',amount_received:0,amount_capturable:0}}},
      cancelPayment:async()=>{assert.equal(active,false);return {status:'cancelled'}}},
    '../lib/retailPricing':{findEffectiveTaxRate:async()=>hooks.tax??null},'../lib/transitionPolicy':{},'./inventoryPosting':{},'../access':{},'./operationRunner':{},
    '../../storefront/lib/storefront-settings':{storefrontHoursFromMetadata:()=>({})},
    '../../storefront/lib/pickup-slots':{pickupSettingsFromMetadata:()=>({}),checkPickupTime:()=>hooks.tooLate?{ok:false,message:'Time passed'}:{ok:true,scheduledFor:null}},'./publicStorefrontProjection':{},
  };
  const cache=new Map();
  function load(file){
    if(cache.has(file))return cache.get(file);
    if(!modules.has(file))modules.set(file,ts.transpileModule(fs.readFileSync(path.join(root,file),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText);
    const exports={};cache.set(file,exports);
    const local=spec=>{
      if(spec==='node:crypto')return require(spec);
      if(Object.hasOwn(deps,spec))return deps[spec];
      if(!spec.startsWith('.'))throw Error('Unexpected dependency '+spec);
      return load(path.join(path.dirname(file),spec+'.ts'));
    };
    vm.runInNewContext(modules.get(file),{exports,require:local,Buffer,Date},{filename:file});return exports;
  }
  const p=load('features/keystone/mutations/pickupOperations.ts');
  const s=load('features/keystone/mutations/storefrontOperations.ts');
  const ctx={prisma:db};cart.guestTokenDigest=s.digest(token);
  const invoke=(fn,fields)=>fn(null,{input:{cartId,token,...fields}},ctx);
  const quote=()=>({cartId,amountCents:cart.totalCents,currencyCode:cart.currencyCode,
    revision:load('features/keystone/lib/pickupPolicy.ts').pickupQuoteRevision(lines,cart)});
  const shown=async()=>{
    const view=await s.storefrontBasket(null,{cartId,token},ctx);
    return {cartId:view.id,amountCents:view.totalCents,currencyCode:view.currencyCode,revision:view.revision};
  };
  const legacy=()=>load('features/keystone/lib/pickupPolicy.ts').pickupRevision(lines,cart.totalCents);
  const post=()=>db.$transaction(()=>p.postPickupSale({...db,
    cart:{findUnique:async()=>({...clone(cart),lines:clone(lines),store})},
    tender:{findUnique:async()=>hooks.sale?{sale:hooks.sale}:null},storeDay:{findFirst:async()=>({id:'locked'})},
  },{cartId,providerId:'p',paymentId:'pi_one',amountCents:200,currencyCode:'USD'}));
  return {cart,lines,product,provider,hooks,calls,locks,shown,post,legacy,sweep:()=>sweep,quote,store,
    validate:fields=>invoke(p.validateStorefrontPickupQuote,fields),
    create:(fields=quote())=>invoke(p.startStorefrontPickupPayment,fields),edit:()=>invoke(s.updateStorefrontBasket,{lineId:'l2',quantity:0}),
    receipt:email=>invoke(p.setStorefrontReceiptEmail,{email})};
}
async function delayed(f,other){
  const pause=f.hooks.create=gate();const a=f.create();
  await Promise.race([pause.entered,a]);
  try{await other()}finally{pause.resume()}
  return a;
}
test('control: create publishes a matching intent outside transaction',async()=>{
  const f=fixture();assert.equal((await f.create()).paymentId,'pi_one');assert.equal(f.cart.metadata.pickupPayment.amountCents,200);
});
test('tab B removes a line during A creation: A must not publish or return checkout',async()=>{
  const f=fixture();await assert.rejects(delayed(f,f.edit),/changed|review/);
  assert.equal(f.cart.totalCents,100);assert.equal(f.cart.metadata.pickupPayment,undefined);
});
test('receipt saved while payment is starting survives publication',async()=>{
  const f=fixture();await delayed(f,()=>f.receipt('shopper@example.invalid'));
  assert.equal(f.cart.metadata.receiptEmail,'shopper@example.invalid');assert.equal(f.cart.metadata.pickupPayment.paymentId,'pi_one');assert.equal(f.cart.metadata.memo,'keep');
});
test('late receipt write cannot erase payment published by the other tab',async()=>{
  const f=fixture();const pause=f.hooks.receipt=gate();const b=f.receipt('shopper@example.invalid');await pause.entered;
  const a=f.create(); await new Promise(resolve=>setImmediate(resolve));pause.resume();await Promise.all([b,a]);
  assert.equal(f.cart.metadata.pickupPayment?.paymentId,'pi_one');assert.equal(f.cart.metadata.receiptEmail,'shopper@example.invalid');
});
test('newer payment wins even with identical cart totals',async()=>{
  const f=fixture();f.hooks.ids=['old','new'];await assert.rejects(delayed(f,f.create),/changed|review/);assert.equal(f.cart.metadata.pickupPayment.paymentId,'pi_new');
});
test('same intent returned to both tabs is idempotent',async()=>{
  const f=fixture();await delayed(f,f.create);assert.equal(f.calls.length,2);assert.equal(f.calls[0],f.calls[1]);assert.equal(f.cart.metadata.pickupPayment.paymentId,'pi_one');
});
test('late create cannot resurrect a retired intent after another tab cancels and edits',async()=>{
  const f=fixture();await assert.rejects(delayed(f,async()=>{await f.create();await f.edit()}),/changed|review/);
  assert.equal(f.cart.metadata.pickupRetired,'pi_one');assert.equal(f.cart.metadata.pickupPayment,undefined);
});
for(const [label,change] of [
  ['expired',f=>f.cart.expiresAt=new Date(0)],['converted',f=>f.cart.status='converted'],
  ['new provider',f=>f.provider.id='other'],['equal total different line',f=>f.lines[0].variantId='another'],
  ['restricted item',f=>f.product.minimumAge=21],['invalid metadata',f=>f.cart.metadata.pickupPayment={broken:true}],
  ['changed retirement marker',f=>{f.cart.metadata.pickupRetired='pi_retired'}],
])test('publication rechecks '+label,async()=>{
  const f=fixture();await assert.rejects(delayed(f,()=>change(f)),/changed|unavailable|restricted|review|verified/i);
  assert.notEqual(f.cart.metadata.pickupPayment?.paymentId,'pi_one');
});
test('expired basket without a payment remains restartable',async()=>{
  const f=fixture();f.cart.expiresAt=new Date(0);await assert.rejects(f.edit(),/^Error: Basket unavailable$/);await assert.rejects(f.create(),/unavailable/);await assert.rejects(f.receipt('x@example.invalid'),/unavailable/);assert.equal(f.calls.length,0);
});
test('expired basket with unresolved attempt never signals safe automatic replacement',async()=>{
  const f=fixture();await f.create();f.cart.expiresAt=new Date(0);await assert.rejects(f.edit(),/could not be verified/);assert.equal(f.cart.metadata.pickupPayment.paymentId,'pi_one');
});
test('clearing a receipt during create stays cleared',async()=>{
  const f=fixture(); f.cart.metadata.receiptEmail='old@example.invalid';
  await delayed(f,()=>f.receipt(''));assert.equal(f.cart.metadata.receiptEmail,undefined);assert.equal(f.cart.metadata.pickupPayment.paymentId,'pi_one');
});
test('payment published and expired between edit preflight and lock cannot signal restart',async()=>{
  const f=fixture();f.hooks.beforeTransaction=()=>{f.cart.metadata.pickupPayment={broken:true};f.cart.expiresAt=new Date(0)};
  await assert.rejects(f.edit(),/could not be verified|in progress/);assert.equal(f.lines.length,2);
});
test('legacy abandoned basket with payment evidence cannot signal restart',async()=>{
  const f=fixture();await f.create();f.cart.status='abandoned';f.cart.expiresAt=new Date(0);
  await assert.rejects(f.edit(),/could not be verified/);
});
test('wrong owner cannot learn expired payment state',async()=>{
  const f=fixture();await f.create();f.cart.expiresAt=new Date(0);f.cart.customerId='other';
  await assert.rejects(f.edit(),/^Error: Basket unavailable$/);
});
test('unavailable metadata is not a valid replacement for an existing attempt',async()=>{
  const f=fixture();await f.create();f.cart.metadata.pickupPayment={bad:true};
  await assert.rejects(f.create(),/verified/);assert.equal(f.calls.length,1);
});
test('same active attempt cannot return a different intent on a resume',async()=>{
  const f=fixture();await f.create();f.hooks.observedId='pi_two';await assert.rejects(f.create(),/changed|verified/);
  assert.equal(f.cart.metadata.pickupPayment.paymentId,'pi_one');
});
test('a receipt update and both create transactions use basket then row locks',async()=>{
  const f=fixture();await f.create();await f.receipt('test@example.invalid');
  assert.equal(f.locks.length,6);
  for(let i=0;i<6;i+=2){assert.match(f.locks[i],/pg_advisory_xact_lock/);assert.match(f.locks[i+1],/Cart.*FOR UPDATE/)}
});
test('abandonment sweep only targets carts with demonstrably empty metadata',async()=>{
  const f=fixture();await f.edit();const where=f.sweep();assert.equal(where.status,'open');assert.equal(where.saleId,null);assert.equal(where.id.not,f.cart.id);
  assert.equal(JSON.stringify(where.metadata),'{"equals":{}}');
});
test('bound attempt cannot be repriced under the same payment pointer',async()=>{
  const f=fixture();await f.create();f.lines[0].variant.defaultPriceCents=150;
  await assert.rejects(f.create(),/Prices changed.*edit your cart/);assert.equal(f.cart.totalCents,200);assert.equal(f.calls.length,1);
  await f.edit(); assert.equal(f.cart.metadata.pickupRetired,'pi_one');assert.equal(f.cart.metadata.pickupPayment,undefined);
});
test('wrong owner gets no payment detail for malformed legacy metadata', async()=>{
  const f=fixture(); f.cart.customerId='other';f.cart.metadata=[];
  await assert.rejects(f.edit(),/^Error: Basket unavailable$/);
});

test('100 displayed vs 150 live: persist review only, then require fresh start',async()=>{
  const f=fixture();f.lines.pop();f.cart.subtotalCents=f.cart.totalCents=100;const stale=f.quote();f.lines[0].variant.defaultPriceCents=150;
  const result=await f.create(stale);assert.equal(result.reviewRequired,true);assert.equal(result.clientSecret,undefined);
  assert.equal(f.cart.totalCents,150);assert.equal(f.calls.length,0);assert.equal(f.cart.metadata.pickupPayment,undefined);
  await assert.rejects(f.create(stale),/Review/);assert.equal(f.calls.length,0);
  const fresh=await f.create();assert.equal(fresh.amountCents,150);assert.equal(fresh.revision,f.quote().revision);assert.equal(f.calls.length,1);
});
test('reject currencies that cannot be displayed as cents',async()=>{
  const f=fixture();f.cart.currencyCode=f.store.currencyCode='JPY';await assert.rejects(f.create(),/currency/);assert.equal(f.calls.length,0);
});
const drift={currency:f=>f.store.currencyCode='CAD',line:f=>f.lines[0].variantId='other',expiry:f=>f.cart.expiresAt=new Date(0)};
for(const [name,mutate] of Object.entries(drift)){
  test('stale start: '+name,async()=>{const f=fixture(),q=f.quote();mutate(f);await assert.rejects(f.create(q),/Review|unavailable/);assert.equal(f.calls.length,0)});
}
for(const [name,mutate] of Object.entries({...drift,
  replaced:f=>f.cart.metadata.pickupPayment.paymentId='pi_other',retired:f=>delete f.cart.metadata.pickupPayment,price:f=>f.lines[0].variant.defaultPriceCents=150,
  slot:f=>f.hooks.tooLate=true,owner:f=>f.cart.customerId='other'})){
  test('Pay refuses '+name+' without writing receipt or starting another attempt',async()=>{
    const f=fixture(),q=await f.create();mutate(f);await assert.rejects(f.validate({...q,email:'a@example.invalid'}),/Review|unavailable|Prices changed|Time passed/);
    assert.equal(f.cart.totalCents,200);assert.equal(f.calls.length,1);assert.equal(f.cart.metadata.receiptEmail,undefined);
  });
}
test('Pay validates and merges receipt only on current attempt',async()=>{
  const f=fixture(),q=await f.create();const result=await f.validate({...q,email:'a@example.invalid'});
  assert.equal(result.ok,true);assert.equal(result.expiresAt,f.cart.expiresAt.getTime());assert.equal(f.cart.metadata.receiptEmail,'a@example.invalid');
  assert.equal(f.cart.metadata.pickupPayment.paymentId,q.paymentId);assert.equal(f.calls.length,1);
});

// integration289: identical gross amounts, different receipt breakdown.
for(const inclusive of [false,true]) for(const phase of ['start','bound-resume','pay']){
  test('289 '+phase+' '+(inclusive?'inclusive':'exclusive')+' tax drift at equal total',async()=>{
    const f=fixture();f.store.pricesIncludeTax=inclusive;f.product.taxCategoryId='tax';
    const shown=await f.shown(),legacy=f.legacy();
    assert.deepEqual([f.cart.subtotalCents,f.cart.taxCents,f.cart.totalCents],[200,0,200]);
    const first=phase==='start'?null:await f.create(shown);
    f.hooks.tax={rate:0.25,inclusive};
    if(!inclusive)for(const l of f.lines)l.variant.defaultPriceCents=80;
    if(!first){
      const reply=await f.create(shown);
      assert.equal(reply.reviewRequired,true);assert.equal(reply.clientSecret,undefined);
      assert.equal(f.cart.metadata.pickupPayment,undefined);assert.equal(f.calls.length,0);
      assert.deepEqual([f.cart.subtotalCents,f.cart.taxCents,f.cart.totalCents],[inclusive?200:160,40,200]);
      const fresh=await f.shown();assert.notEqual(fresh.revision,shown.revision);assert.equal(f.legacy(),legacy);
      await assert.rejects(f.create(shown),/Review/);assert.equal(f.calls.length,0);
      const accepted=await f.create(fresh);assert.equal(accepted.revision,fresh.revision);
      assert.equal((await f.validate(accepted)).ok,true);assert.equal(f.calls.length,1);
    }else{
      const before=clone({cart:f.cart,lines:f.lines});
      const attempt=phase==='pay'?f.validate({...shown,paymentId:first.paymentId,email:'new@example.invalid'}):f.create(shown);
      await assert.rejects(attempt,/Prices changed/);
      assert.deepEqual({cart:f.cart,lines:f.lines},before);assert.equal(f.calls.length,1);
      assert.equal(f.cart.metadata.pickupPayment.revision,legacy);
      assert.equal(f.cart.metadata.pickupPayment.quoteRevision,shown.revision);
      f.hooks.tax=null;for(const l of f.lines)l.variant.defaultPriceCents=100;
      const retry=await f.create(shown);assert.equal(retry.paymentId,first.paymentId);
      assert.equal(f.calls.length,1);assert.equal((await f.validate(retry)).ok,true);
    }
  });
}
test('offsetting line subtotals, labels and units cannot reuse consent at equal aggregate money',async()=>{
  for(const key of ['subtotalCents','titleSnapshot','unitPriceCents','taxCents']){
    const f=fixture(),shown=await f.shown(),first=await f.create(shown);
    if(key==='titleSnapshot')f.lines[0][key]='Different';else{f.lines[0][key]--;f.lines[1][key]++}
    const now=await f.shown();assert.notEqual(now.revision,shown.revision);
    await assert.rejects(f.create(shown),/Review/);await assert.rejects(f.create(now),/verified/);
    await assert.rejects(f.validate(first),/Review/);await assert.rejects(f.post(),/Basket changed/);assert.equal(f.calls.length,1);
  }
});
test('publication refuses changed tax even with unchanged total',async()=>{
  const f=fixture(),shown=await f.shown();
  await assert.rejects(delayed({hooks:f.hooks,create:()=>f.create(shown)},async()=>{f.cart.taxCents=40}),/changed/);
  assert.equal(f.cart.metadata.pickupPayment,undefined);
});
test('expiry on retry preserves payment and refuses resume or Pay',async()=>{
  const f=fixture(),shown=await f.shown(),first=await f.create(shown),pointer=clone(f.cart.metadata.pickupPayment);
  f.cart.expiresAt=new Date(0);await assert.rejects(f.create(shown),/unavailable/);await assert.rejects(f.validate(first),/unavailable/);
  assert.deepEqual(f.cart.metadata.pickupPayment,pointer);assert.equal(f.calls.length,1);
});
test('legacy binding cannot resume or Pay but reaches normal posting gates and tender replay',async()=>{
  const f=fixture(),shown=await f.shown(),first=await f.create(shown);
  assert.equal(f.calls[0],'pickup-'+f.cart.id+'-'+f.legacy().slice(0,24));
  delete f.cart.metadata.pickupPayment.quoteRevision;
  await assert.rejects(f.create(shown),/verified/);await assert.rejects(f.validate(first),/Review/);assert.equal(f.calls.length,1);
  await assert.rejects(f.post(),/period is locked/);
  f.hooks.sale={id:'existing'};const replay=await f.post();assert.equal(replay.created,false);assert.equal(replay.sale.id,'existing');
});
test('malformed quote evidence is not legacy',async()=>{
  const f=fixture(),shown=await f.shown(),first=await f.create(shown);f.cart.metadata.pickupPayment.quoteRevision=null;
  await assert.rejects(f.create(shown),/verified/);await assert.rejects(f.validate(first),/verified/);
  await assert.rejects(f.post(),/does not belong/);assert.equal(f.calls.length,1);
});

for(const status of ['requires_capture','requires_action','requires_confirmation','processing','succeeded','canceled','unknown']){
  test('295 resume and Pay do not unlock '+status,async()=>{
    const f=fixture(),q=await f.shown(),first=await f.create(q);f.hooks.status=status;
    const saved=clone(f.cart.metadata);await assert.rejects(f.create(q),/verified/);
    await assert.rejects(f.validate({...first,email:'new@example.invalid'}),/verified/);
    assert.equal(f.calls.length,1);assert.deepEqual(f.cart.metadata,saved);
  });
}
