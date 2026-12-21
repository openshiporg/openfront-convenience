// Offline POS projection -> page -> existing register guards. No DB or financial writes.
const fs=require('node:fs'), path=require('node:path'), vm=require('node:vm');
const test=require('node:test'), assert=require('node:assert/strict'), ts=require('typescript');
const root=path.join(__dirname,process.argv[2]||'..','features');
const compiled=new Map();
function load(file,ports={}){
  if(!compiled.has(file))compiled.set(file,ts.transpileModule(fs.readFileSync(path.join(root,file),'utf8'),{
    fileName:file,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}
  }).outputText);
  const exports={};
  function local(key){
    if(key==='react/jsx-runtime'||key==='node:crypto')return require(key);
    if(Object.hasOwn(ports,key))return ports[key];
    if(key.startsWith('../lib/'))return new Proxy({},{get:(_,k)=>String(k).startsWith('normalize')?()=>null:undefined});
    if(file.endsWith('PosPage.tsx'))return new Proxy({},{get:(_,k)=>String(k)});
    throw Error('Unexpected dependency '+key);
  }
  vm.runInNewContext(compiled.get(file),{exports,require:local},{filename:file});return exports;
}
const access=load('keystone/access.ts');
const actor=load('keystone/lib/operationActor.ts',{'../access':access});
const projection=load('keystone/mutations/platformProjection.ts',{
  '../access':access,'./pickupOperations':{reconcileOpenPickupPayments:async()=>{}},
  '../../platform/lib/labels':{shortRef:x=>x},'../../platform/lib/form-values':{},
  '../../storefront/lib/storefront-settings':{},'../../storefront/lib/pickup-slots':{},
});
const scope={businessId:'shop',storeId:'here'};
const employee=(id,rights={},store='here')=>({id,status:'active',employeeNumber:id,user:{name:id},
  business:{id:'shop',status:'active'},stores:[{id:store,businessId:'shop'}],role:{id:'role',businessId:'shop',canReadSales:true,canReadCash:true,...rights}});
const cashier=employee('cashier',{canManageCash:true});
const manager=employee('manager',{canManageCash:true,canManagePeople:true});
const shift=(id,employeeId,status='clocked_in',storeId='here')=>({...scope,id,shiftNumber:id,employeeId,status,storeId});
const shifts=[shift('foreign','cashier'),shift('mine','manager'),shift('closed','manager','completed'),shift('other-store','manager','clocked_in','there')];
function matching(where,row){return Object.entries(where).every(([k,v])=>v?.in?v.in.includes(row[k]):row[k]===v)}
function shiftRows({where,select,take},rows=shifts){
  return rows.filter(row=>matching(where,row)).slice(0,take??rows.length).map(row=>select?Object.fromEntries(Object.keys(select).map(k=>[k,row[k]])):row);
}
function session(employees){return {itemId:'user',data:{employees}}}
async function page(employees,rows=shifts){
  const tables={business:[{id:'shop',name:'Shop'}],store:[{id:'here',name:'Store',currencyCode:'USD'}],employee:[cashier,manager],register:[{id:'register',name:'Front'}]};
  const prisma=new Proxy({},{get:(_,model)=>({findMany:async args=>model==='shift'?shiftRows(args,rows):tables[model]??[],count:async()=>0,findFirst:async()=>null})});
  const view=await projection.conveniencePlatformProjection(null,{input:{surface:'pos',...scope}},{prisma,session:session(employees),sudo:()=>({})});
  const pos=load('platform/pos/PosPage.tsx',{'../lib/projection':{getPlatformProjection:async()=>({projection:view})},
    '@/features/dashboard/actions/auth':{getAuthenticatedUser:async()=>({success:true,data:{authenticatedItem:{role:{permissions:employees.some(e=>e.role.canManagePeople)?['canManagePeople']:[]}}}})},
    './register-close-actions':{registerCloseActorId:async()=>''},'../lib/form-values':{zonedNowInput:()=>''}});
  const tree=await pos.PosPage({searchParams:{}});
  function walk(node){if(Array.isArray(node))return node.flatMap(walk);if(!node?.props)return [];return [node,...walk(node.props.children)]}
  const till=tree.props.children.props.sections.find(x=>x.id==='till');
  const panel=walk(till.content).find(n=>n.props.title==='Open till');
  assert.ok(panel);
  const fields=walk(panel);const field=name=>fields.find(n=>n.props.name===name)?.props;
  function options(name){const p=field(name);if(!p)return [];if(p.options)return p.options.map(x=>x.id);
    return p.type==='hidden'?[p.value]:walk(p.children).map(n=>n.props.value).filter(Boolean)}
  return {controls:view.controls,fields,field,options,clockIn:walk(till.content).some(n=>n.props.title==='Clock in')};
}
// Stop at the first attempted insert, before even an in-memory opening float.
async function guard(who,employeeId,shiftId){
  const input={...scope,employeeId,shiftId,registerId:'register',openingCashCents:0};
  const cash=load('keystone/mutations/cashOperations.ts',{'./operationRunner':{runIdempotentOperation:async args=>{
    await actor.assertOperationActor({...args,session:session([who]),operationInput:args.input});
    return args.execute({register:{findFirst:async()=>({id:'register'})},employee:{findFirst:async()=>({id:employeeId})},
      shift:{findFirst:async args=>shiftRows(args)[0]},registerSession:{findFirst:async()=>null,create:()=>{throw Error('eligible before insert')}}});
  }}});
  return cash.openRegisterSession(null,{input},{}).catch(e=>e.message);
}
test('real actor and shift guards distinguish self, other, closed, no shift',async()=>{
  assert.match(await guard(manager,'cashier','foreign'),/must match the authenticated/);
  for(const id of ['foreign','closed','other-store'])assert.match(await guard(manager,'manager',id),/Open shift not found/);
  for(const id of [null,'mine'])assert.equal(await guard(manager,'manager',id),'eligible before insert');
});
test('Open till offers only the manager as cashier and only their open shift',async()=>{
  const p=await page([manager]);const ids=p.options('employeeId'),links=p.options('shiftId');
  console.log({ids,links,actor:await guard(manager,ids[0],null),shift:await guard(manager,'manager',links[0])});
  assert.deepEqual([...ids],['manager']);assert.deepEqual([...links],['mine']);
  assert.equal(p.field('employeeId').value??p.field('employeeId').defaultValue,'manager');
  assert.ok(!p.field('shiftId').required);assert.equal(p.clockIn,true);assert.equal(p.controls.employees.length,2);assert.equal(p.controls.shifts.length,2);
});
test('cashier can open without people permission, never under manager shift',async()=>{
  const p=await page([cashier]);assert.deepEqual([...p.options('employeeId')],['cashier']);assert.deepEqual([...p.options('shiftId')],['foreign']);
  assert.equal(p.clockIn,false);assert.equal(await guard(cashier,'cashier',null),'eligible before insert');
});
test('POS reader without local cash rights cannot submit Open till',async()=>{
  const reader=employee('viewer');const p=await page([reader,employee('elsewhere',{canManageCash:true},'there')]);
  assert.ok(!p.fields.some(n=>n.props.submit==='Open register'));assert.deepEqual(p.options('employeeId'),[]);
});
test('a single own shift on break remains available behind 50 more recent shifts',async()=>{
  const rows=Array.from({length:50},(_,i)=>shift('row'+i,'other','completed'));
  const p=await page([cashier],[...rows,shift('break','cashier','on_break')]);
  assert.deepEqual([...p.options('shiftId')],['break']);assert.equal(p.field('shiftId').defaultValue,'break');
});
test('no open shift still permits the signed-in cashier to open unlinked',async()=>{
  const p=await page([cashier],[]);assert.deepEqual([...p.options('shiftId')],[]);
  assert.ok(p.fields.some(n=>n.props.submit==='Open register'));
  assert.equal(p.field('employeeId').value,'cashier');assert.ok(!p.field('shiftId')?.required);
});
test('use the cash-authorized employee rather than the first active record',async()=>{
  const p=await page([employee('reader'),manager]);assert.deepEqual([...p.options('employeeId')],['manager']);assert.equal(p.field('employeeId').value,'manager');
  assert.deepEqual([...p.options('shiftId')],['mine']);
});
test('inactive cash role does not make a POS reader eligible',async()=>{
  const p=await page([employee('reader'),{...manager,status:'inactive'}]);
  assert.ok(!p.fields.some(n=>n.props.submit==='Open register'));
});
test('two own shifts never silently choose one; cross-business and other-store options excluded',async()=>{
  const p=await page([manager],[...shifts,shift('second','manager','on_break'),{...shift('other','manager'),businessId:'another'}]);
  assert.deepEqual([...p.options('shiftId')],['mine','second']);assert.equal(p.field('shiftId').defaultValue,'');
  assert.ok(p.field('shiftId').children.some(child=>child?.props?.value===''));
});
