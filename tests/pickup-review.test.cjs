// Real checkout component and action code, isolated hooks and SDK boundary; never calls a provider.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path'),ts=require('typescript');
const root=path.join(__dirname,process.argv[2]||'..');
const files=new Map();
function load(file,deps){
  if(!files.has(file))files.set(file,ts.transpileModule(fs.readFileSync(path.join(root,file),'utf8'),{fileName:file,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}}).outputText);
  const exports={};vm.runInNewContext(files.get(file),{exports,require:k=>{if(k==='node:crypto'||k==='react/jsx-runtime')return require(k);assert.ok(Object.hasOwn(deps,k),k);return deps[k]},window:deps.window,URLSearchParams,URL});return exports;
}
const quote={cartId:'basket-00001',amountCents:100,currencyCode:'USD',revision:'a'.repeat(64)};
const payment={...quote,paymentId:'pi_old',clientSecret:'offline',publishableKey:'offline'};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function screen(change={},search=''){
  const calls=[], states=new Map(),effects=[];let frame;

  const hooks={useState(initial){const data=frame.data,i=frame.i++;if(!(i in data))data[i]=initial;return [data[i],value=>{data[i]=value}]},
    useRef:v=>hooks.useState({current:v})[0],useEffect:fn=>{const i=frame.i++;if(!(i in frame.data)){frame.data[i]=true;effects.push(fn)}}};
  const actions={startPickupPayment:async()=>{calls.push('start');return {ok:true,payment:{...payment,...change}}},
    saveReceiptEmail:async()=>({ok:true}),savePickupTime:async()=>({ok:true}),
    validatePickupQuote:async()=>{calls.push('validate');return {ok:true,expiresAt:Date.now()+60000}},
    settlePickup:async()=>{calls.push('settle');return {state:'processing'}}};
  const deps={react:hooks,'../actions':actions,window:{location:{origin:'https://shop.invalid',search,assign:()=>calls.push('redirect')}},
    '@stripe/stripe-js':{loadStripe:async()=>{calls.push('load');return {}}},
    '@stripe/react-stripe-js':{Elements:'elements',PaymentElement:'card',useElements:()=>({}),useStripe:()=>({confirmPayment:async()=>{calls.push('confirm');return {paymentIntent:{id:'pi_old',status:'succeeded'}}}})}};
  const {PickupPayment}=load('features/storefront/components/PickupPayment.tsx',deps);
  function render(){const nodes=[];
    function visit(n){if(Array.isArray(n))return n.forEach(visit);if(!n?.props)return;
      if(typeof n.type==='function'){if(!states.has(n.type))states.set(n.type,[]);frame={data:states.get(n.type),i:0};visit(n.type(n.props));return}
      nodes.push(n);visit(n.props.children)}
    visit({type:PickupPayment,props:{quote,total:'$1.00',scheduledFor:''}});for(const fn of effects.splice(0))fn();return nodes;
  }
  async function open(){render();await flush();const nodes=render();const review=nodes.find(n=>n.type==='button'&&n.props.type==='button'&&n.props.onClick);if(review)await review.props.onClick();await flush();return render()}
  return {calls,actions,render,open};
}
test('mount does not start a payment or mount card fields before explicit review',async()=>{
  const s=screen();s.render();await flush();assert.deepEqual(s.calls,[]);assert.ok(s.render().some(n=>n.type==='button'&&n.props.onClick));
});
for(const [name,change] of [['100 displayed vs 150 charged',{amountCents:150}],['currency changed',{currencyCode:'CAD'}],['same cents different cart',{cartId:'basket-00002'}],['same total different lines',{revision:'b'.repeat(64)}],['malformed amount',{amountCents:'100'}]]){
  test('review required: '+name,async()=>{
    const s=screen(change);const nodes=await s.open();assert.ok(s.calls.includes('start'));
    assert.equal(nodes.some(n=>n.type==='form'),false);assert.ok(!s.calls.includes('load'));
    assert.ok(nodes.some(n=>n.type==='a'&&n.props.href==='/checkout'));assert.ok(!s.calls.includes('confirm'));
  });
}
test('expired basket on submit blocks confirmation and demands a new review',async()=>{
  const s=screen();const form=(await s.open()).find(n=>n.type==='form');assert.ok(form);
  s.actions.validatePickupQuote=async()=>({ok:false,message:'Basket unavailable'});
  await form.props.onSubmit({preventDefault(){}});await flush();assert.ok(!s.calls.includes('confirm'));assert.ok(!s.render().some(n=>n.type==='form'));
});
test('matching explicit review then double submit dispatches once, after validation',async()=>{
  const s=screen();const nodes=await s.open();const form=nodes.find(n=>n.type==='form');assert.ok(form);assert.ok(!s.calls.includes('confirm'));
  const event={preventDefault(){}};form.props.onSubmit(event);form.props.onSubmit(event);await flush();
  assert.deepEqual(s.calls,['start','load','validate','confirm','settle']);
});
test('redirect marker never opens a new payment or calls confirm',async()=>{
  const s=screen({},'?payment_intent=pi_old');s.render();await flush();assert.deepEqual(s.calls,[]);assert.ok(s.render().some(n=>n.props.children==='Check payment status'));assert.ok(!s.render().some(n=>n.type==='form'));
});
test('expiry while response in flight cannot dispatch confirmation',async()=>{
  const s=screen();const form=(await s.open()).find(n=>n.type==='form');s.actions.validatePickupQuote=async()=>({ok:true,expiresAt:Date.now()-1});
  form.props.onSubmit({preventDefault(){}});await flush();assert.ok(!s.calls.includes('confirm'));
});
function actions(cartId){
  const calls=[];
  const module=load('features/storefront/actions.ts',{'next/headers':{cookies:async()=>({})},'next/navigation':{},'next/cache':{},
    '@/features/dashboard/lib/keystoneClient':{keystoneClient:async(_,args)=>{calls.push(args);return {success:false,error:'changed'}}},
    '@/features/dashboard/lib/authFlow':{},'./lib/password-rules':{},'./lib/data':{},'./lib/auth-errors':{},'./lib/reorder':{},
    './lib/basket-cookies':{readBasket:()=>({cartId,token:'offline'})}});return {module,calls};
}
test('old tab cannot prepare, save or settle against a replacement basket cookie',async()=>{
  const {module,calls}=actions('basket-00002');assert.equal((await module.startPickupPayment(quote)).ok,false);assert.equal(calls.length,0);
  assert.equal((await module.validatePickupQuote(payment,'','')).ok,false);assert.equal((await module.settlePickup(quote.cartId,payment.paymentId)).state,'error');assert.equal(calls.length,0);
});

for(const query of ['payment_intent=pi_old&payment_intent=pi_other','payment_intent=pi_old&payment_intent=pi_old',
  'payment_intent=pi_old&redirect_status=failed&redirect_status=succeeded','payment_intent=pi_old&payment_intent_client_secret=pi_old_secret_a&payment_intent_client_secret=pi_old_secret_b',
  'payment_intent=pi_old&payment_intent_client_secret=pi_other_secret_a','payment_intent=','payment_intent[]=pi_old','payment_intent=pi_old&setup_intent=other']){
  test('295 ambiguous return refuses before any request: '+query,async()=>{
    const s=screen({},'?'+query);s.render();await flush();const nodes=s.render();
    assert.ok(nodes.some(n=>n.props.role==='alert'));assert.ok(!nodes.some(n=>['form','button','card'].includes(n.type)));
    assert.deepEqual(s.calls,[]);
  });
}
test('295 single return explicitly observes, never confirms',async()=>{
  const s=screen({},'?payment_intent=pi_old&redirect_status=failed');let args;
  s.actions.settlePickup=async(...a)=>{args=a;return {state:'processing',received:true}};
  s.render();s.render().find(n=>n.props.children==='Check payment status').props.onClick();await flush();
  assert.deepEqual(args,[quote.cartId,'pi_old',true]);assert.deepEqual(s.calls,[]);
  assert.ok(s.render().some(n=>String(n.props.children).startsWith('Payment received.')));
});
