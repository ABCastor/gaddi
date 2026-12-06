import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { approvalMessage } from '../../daemon/proof.ts';
import { isRecord } from '../../shared/protocol.ts';
import type { BrokerParams, ChromeRequest, Reply } from '../../shared/protocol.ts';
import type { FakeDaemon } from '../bridge/fake-daemon.ts';

// Production broker -> native transport relay -> real extension -> local HTTP fixture.
// Only op and owner authentication are stand-ins. No installed service, vault or real account.
// downloadHold: start the broker with an opt-in hold.downloads overlay and exercise only
// the held capture path. Without it, the default policy is exercised: captures do not ask.
export async function exerciseHelperBroker({site,daemon,state,username,password,reset,downloadHold=false,prefilled}: {
  site:string; daemon:Pick<FakeDaemon,'request'>; state:string; username:string; password:string; reset:()=>void; downloadHold?:boolean; prefilled?:string;
}) {
  const repo=path.resolve(import.meta.dirname,'../..'), home=path.join(state,'helper-broker'); fs.mkdirSync(home);
  const socket=path.join(os.tmpdir(),`gaddi-helper-broker-${process.pid}.sock`), lock=path.join(home,'locked'), saves=path.join(home,'saves');
  const {publicKey,privateKey}=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  fs.writeFileSync(path.join(home,'approver.pub'),publicKey.export({type:'spki',format:'pem'}));
  fs.writeFileSync(path.join(home,'op'),`#!${process.execPath}
import fs from 'node:fs'; const args=process.argv.slice(2);
if(fs.existsSync(${JSON.stringify(lock)})){setTimeout(()=>console.log('[]'),8000);}else if(args[1]==='create'){
 let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{const value=JSON.parse(input);
 if(args[args.indexOf('--vault')+1]!=='aaaaaaaaaaaaaaaaaaaaaaaaaa'||!args.includes('--generate-password=letters,digits,symbols,32'))process.exit(2);
 fs.appendFileSync(${JSON.stringify(saves)},'saved\\n');console.log(JSON.stringify({id:'helper-new-item',title:value.title,vault:{id:'aaaaaaaaaaaaaaaaaaaaaaaaaa'}}));});
}else if(args[1]==='list')console.log(JSON.stringify([{id:'helper-new-item',title:'Helper fixture',urls:[{href:${JSON.stringify(site)}}]},{id:'other-site-item',title:'Other site',urls:[{href:'https://other.example'}]}]));
else if(args.includes('label=password'))console.log(${JSON.stringify(JSON.stringify({label:'password',value:password}))});
else console.log(${JSON.stringify(JSON.stringify([{label:'username',value:username},{label:'password',value:password}]))});
`,{mode:0o700});
  fs.writeFileSync(path.join(home, 'agent-cred'), 'agent-value-from-file\n', { mode: 0o600 });
const env={...process.env,PATH:`${home}:${process.env.PATH}`,GADDI_HOME:home,GADDI_SOCKET:socket,GADDI_OP_TOKEN_FILE:path.join(home,'agent-cred'),GADDI_OP_HOME:path.join(home,'op-home'),
    GADDI_AUDIT:path.join(home,'audit.jsonl'),GADDI_STATE:path.join(home,'state.json'),GADDI_APPROVER_PUB:path.join(home,'approver.pub'),GADDI_APP_LAUNCHER:'/usr/bin/true',GADDI_POLICY_OFF:process.env.GADDI_HELPER_POLICY_OFF==='1'?'1':'0'};
  if(downloadHold)fs.writeFileSync(path.join(home,'policy.json'),JSON.stringify({hold:{downloads:true}}));
  let entry=path.join(repo,'daemon/daemon.mjs');
  // Falsification mutants: each removes one guarantee so its assertion must go red.
  const mutations:Record<string,[string,string,string]>={
    'create-hold':['daemon/daemon.ts',"check: creating ? creationCheck(site) : checkSignin(policy, site)","check: creating ? { outcome: 'allow' } : checkSignin(policy, site)"],
    // NEW-LOGIN honours Always allow: back to a creation that always asks.
    'create-ignores-remember':['daemon/daemon.ts',"check: creating ? creationCheck(site) : checkSignin(policy, site)","check: creating ? { outcome: 'hold', reason: 'create and save a new 1Password login' } : checkSignin(policy, site)"],
    // SECRET-FILL is judged like a sign-in: without that rule it would fill without asking.
    'fill-ungated':['daemon/daemon.ts',"        check = checkSignin(policy, site);\n        gateKind = 'signin';","        gateKind = 'signin';"],
    'fill-releases-ambiguous':['daemon/daemon.ts',"    fillClaim?.settle('ambiguous');","    fillClaim?.settle('not-dispatched');"],
    'fill-burns-retry':['daemon/approvals.ts',"      resolve(a, 'granted');\n      return true;", "      resolve(a, 'used');\n      return false;"],
    // SECRET-FILL-ELSEWHERE: another site's login filled with no card; on a sign-in card (Always allow on offer); or
    // waived wherever this page's own logins are remembered.
    'foreign-fill-ungated':['daemon/daemon.ts',"check = { outcome: 'hold', reason: 'fill a password saved for another site' };","check = { outcome: 'allow' };"],
    'foreign-fill-signin-card':['daemon/daemon.ts',"        gateKind = 'type';\n        // Signed with the card","        gateKind = 'signin';\n        // Signed with the card"],
    'foreign-fill-remembered':['daemon/daemon.ts',"check = { outcome: 'hold', reason: 'fill a password saved for another site' };","check = policy.signin?.remember.includes(site) ? { outcome: 'allow' } : { outcome: 'hold', reason: 'fill a password saved for another site' };"],
    'download-always-hold':['daemon/downloads.ts',"!policy.off && policy.hold.downloads === true ?","!policy.off ?"],
    'download-ignores-switch':['daemon/downloads.ts',"!policy.off && policy.hold.downloads === true ?","false ?"],
    'download-drops-click-hold':['daemon/daemon.ts',"check = strictest(check, checkDownload(policy));","check = checkDownload(policy);"],
  };
  const mutation=process.env.GADDI_HELPER_BREAK_CREATE_HOLD==='1'?'create-hold':process.env.GADDI_HELPER_MUTATE;
  if(mutation) {
    assert.ok(Object.hasOwn(mutations,mutation),`unknown mutation ${mutation}`);
    const [relative,marker,replacement]=mutations[mutation]!;
    const mutant=path.join(home,'mutant');fs.mkdirSync(mutant);
    for(const dir of ['daemon','shared','policy'])fs.cpSync(path.join(repo,dir),path.join(mutant,dir),{recursive:true});
    fs.writeFileSync(path.join(mutant,'package.json'),JSON.stringify({type:'module'}));
    const file=path.join(mutant,relative),source=fs.readFileSync(file,'utf8');
    assert.equal(source.split(marker).length,2,`${mutation} mutation point`);
    fs.writeFileSync(file,source.replace(marker,replacement));
    entry=path.join(mutant,'daemon/daemon.mjs');
  }
  const broker=spawn(process.execPath,[entry],{env,stdio:['ignore','ignore','pipe']});
  let diagnostics='';broker.stderr.on('data',chunk=>diagnostics+=chunk);
  const clients=new Set<net.Socket>(); let bridge:net.Socket|undefined;
  const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
  const safe=(value:unknown)=>{assert.ok(!JSON.stringify(value).includes(password),'helper public output must not contain the generated password');
    if(prefilled)assert.ok(!JSON.stringify(value).includes(prefilled),'helper public output must not contain a value a page put in a password field');};
  function call(method:string,params:BrokerParams={}):Promise<Reply>{
    return new Promise((resolve,reject)=>{
      const client=net.connect(socket);clients.add(client);let buffer='';const id=crypto.randomUUID();
      const timer=setTimeout(()=>{client.destroy();reject(new Error('Helper broker request timed out'));},30000);
      client.setEncoding('utf8');client.on('connect',()=>client.write(JSON.stringify({id,method,params:{caller:'helper-acceptance',...params}})+'\n'));
      client.on('error',e=>{clearTimeout(timer);reject(e);});
      client.on('data',chunk=>{buffer+=chunk;const end=buffer.indexOf('\n');if(end<0)return;clearTimeout(timer);client.destroy();const reply=JSON.parse(buffer.slice(0,end)) as Reply;safe(reply);resolve(reply);});
    });
  }
  async function result(method:string,params:BrokerParams={}){const reply=await call(method,params);assert.equal(reply.error,undefined,`helper ${method}`);return reply.result;}
  async function approve(id:string,remember=false){
    const list=await result('approvals.list');assert.ok(isRecord(list)&&Array.isArray(list.pending));
    const approval=list.pending.find(a=>isRecord(a)&&a.id===id);assert.ok(isRecord(approval));
    const ts=Date.now(),sig=crypto.sign('sha256',Buffer.from(approvalMessage('grant',approval,ts,remember)),privateKey).toString('base64');
    await result('approval.grant',{id,proof:{ts,sig},remember});
  }
  async function action(method:string,params:BrokerParams){
    let reply=await call(method,params);
    if(reply.error?.code==='held'){const id=reply.error.approval!.id;await approve(id);reply=await call(method,{...params,approval:id});}
    assert.equal(reply.error,undefined,`helper action ${method}`);return reply.result;
  }
  const output=path.join(os.tmpdir(),`gaddi-helper-export-${crypto.randomUUID()}.zip`);
  // Outside Downloads and temp: refused before any write (the state dir itself lives under temp).
  const outsideOutput=path.join(os.homedir(),`gaddi-helper-outside-${crypto.randomUUID()}.zip`);
  try {
    for(let n=0;n<200&&!fs.existsSync(socket)&&broker.exitCode===null;n++)await pause(20);
    assert.ok(fs.existsSync(socket),'helper broker started');
    bridge=net.connect(socket);bridge.setEncoding('utf8');let buffer='';
    bridge.on('connect',()=>bridge!.write(JSON.stringify({id:'attach',method:'bridge.attach',params:{kind:'chrome'}})+'\n'));
    bridge.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))>=0){
      const request=JSON.parse(buffer.slice(0,end)) as ChromeRequest;buffer=buffer.slice(end+1);if(request.id==='attach')continue;
      void daemon.request(request.method,request.params,25000,undefined,request.deadline).then(reply=>bridge?.write(JSON.stringify({...reply,id:request.id})+'\n'));
    }});
    for(let n=0;n<100;n++){const status=await result('bridge.status');if(isRecord(status)&&status.connected)break;await pause(20);}
    if(!process.env.GADDI_HELPER_ONLY_DOWNLOAD&&!downloadHold) {
    reset();
    const opened=await action('open',{url:site+'/signup',group:'Helper fixture'});assert.ok(isRecord(opened)&&typeof opened.id==='number');const tab=opened.id;
    const create={title:'Helper fixture',username,vault:'aaaaaaaaaaaaaaaaaaaaaaaaaa'};
    const held=await result('signin',{tab,create});assert.ok(isRecord(held)&&held.step==='approval','ASSERT_HELPER_CREATE_HOLD');
    assert.equal(fs.existsSync(saves),false,'new login is not saved before signed approval');
    const pending=await result('approvals.list');assert.ok(isRecord(pending)&&Array.isArray(pending.pending));
    const card=pending.pending.at(-1);assert.ok(isRecord(card)&&typeof card.id==='string');
    await approve(card.id);
    for (const changed of [{...create,vault:'bbbbbbbbbbbbbbbbbbbbbbbbbb'},{...create,username:'changed@example.test'}]) {
      const swapped=await result('signin',{tab,create:changed,approval:card.id});
      assert.ok(isRecord(swapped)&&swapped.outcome!=='filled','ASSERT_CREATE_BINDING');
      assert.equal(fs.existsSync(saves),false,'changed vault/username cannot spend the signed create');
    }
    const invalidCreate={...create,password:'fixture-forbidden-field'};
    const invalid=await result('signin',{tab,create:invalidCreate});
    assert.ok(isRecord(invalid)&&invalid.outcome==='failed'&&invalid.step==='signin','ASSERT_CREATE_REJECT_SECRET');
    assert.equal(fs.existsSync(saves),false);
    const filled=await result('signin',{tab,create,approval:card.id});assert.ok(isRecord(filled)&&filled.outcome==='filled','ASSERT_HELPER_CREATE_FILL: '+JSON.stringify(filled));
    assert.equal(fs.readFileSync(saves,'utf8'),'saved\n','exactly one NEW item');
    const replay=await result('signin',{tab,create,approval:card.id});assert.ok(isRecord(replay)&&replay.outcome==='failed');
    assert.equal(fs.readFileSync(saves,'utf8'),'saved\n','approval replay cannot save a second item');
    await action('click',{tab,selector:'button'});
    for(let n=0;n<50;n++){const page=await result('look',{tab});if(isRecord(page)&&String(page.text).includes('Signed in'))break;await pause(100);}
    const page=await result('look',{tab});assert.ok(isRecord(page)&&String(page.text).includes('Signed in'),'fixture server accepted signup');
    await result('close',{tabs:[tab]});
    console.log('PASS public broker signup: signed create, one saved item, trusted fill, ordinary gated submit, server acceptance, no secret output');

    // The journeys below need the real extension and pages (browser.test.ts passes prefilled); the fake transport
    // of tests/downloads/broker.test.ts covers only the contracts above.
    if (prefilled) {
    // SECRET-FILL: a password field filled from a named 1Password item, judged like a sign-in, value never shown.
    reset();const loginTab=await action('open',{url:site+'/login?sticky'});assert.ok(isRecord(loginTab)&&typeof loginTab.id==='number');
    const literal=await call('type',{tab:loginTab.id,selector:'[name=password]',text:'typed-by-an-agent'});
    assert.equal(literal.error?.code,'denied','ASSERT_FILL_LITERAL_STILL_DENIED');
    assert.match(literal.error?.message??'',/secret:<1Password item title or ID>.*owner approves/,'ASSERT_FILL_LITERAL_NAMES_SECRET');
    const unknown=await call('type',{tab:loginTab.id,selector:'[name=password]',secret:'No such login'});
    assert.ok(unknown.error&&unknown.error.code!=='held'&&/No 1Password login has that title or ID/.test(unknown.error.message),'ASSERT_FILL_UNKNOWN_REFUSED: '+JSON.stringify(unknown.error));
    // SECRET-FILL-ELSEWHERE: a login saved for another site is held for one owner decision, not refused; its card names
    // the login, where it is saved and this page, offers no Always allow, and its approval fills exactly once.
    const foreignArgs={tab:loginTab.id,selector:'[name=password]',secret:'Other site'};
    const foreign=await call('type',foreignArgs);
    assert.equal(foreign.error?.code,'held','ASSERT_FOREIGN_FILL_HELD: '+JSON.stringify(foreign.error));
    const foreignId=foreign.error!.approval!.id;
    const foreignCard=(await result('approvals.list') as {pending:Record<string,unknown>[]}).pending.find(a=>a.id===foreignId);
    assert.ok(foreignCard&&foreignCard.kind==='type'&&foreignCard.site===undefined&&foreignCard.rememberable!==true&&foreignCard.holdKind==='custom'&&foreignCard.alwaysKind===undefined
      &&foreignCard.detail==='the password of Other site, saved for other.example'&&foreignCard.url===site+'/login'
      &&String(foreignCard.atStake).includes('other.example')&&String(foreignCard.atStake).includes(site+'/login'),'ASSERT_FOREIGN_FILL_CARD: '+JSON.stringify(foreignCard));
    {
      // No remember form exists for this card (proof.ts refuses to build one), so even a valid signature cannot add one.
      assert.throws(()=>approvalMessage('grant',foreignCard,Date.now(),true),/remember a site/,'ASSERT_FOREIGN_FILL_NOT_REMEMBERABLE');
      const ts=Date.now(),sig=crypto.sign('sha256',Buffer.from(approvalMessage('grant',foreignCard,ts)),privateKey).toString('base64');
      const remembered=await call('approval.grant',{id:foreignId,proof:{ts,sig},remember:true});
      assert.equal(remembered.error?.code,'approval-invalid','ASSERT_FOREIGN_FILL_NOT_REMEMBERABLE: '+JSON.stringify(remembered));
    }
    await approve(foreignId);
    const foreignFilled=await result('type',{...foreignArgs,approval:foreignId});
    assert.ok(isRecord(foreignFilled)&&foreignFilled.typed===true,'ASSERT_FOREIGN_FILL_TYPED: '+JSON.stringify(foreignFilled));
    const foreignReplay=await call('type',{...foreignArgs,approval:foreignId});
    assert.ok(foreignReplay.error&&foreignReplay.result===undefined,'ASSERT_FOREIGN_FILL_ONE_SHOT: '+JSON.stringify(foreignReplay));
    const foreignAgain=await call('type',foreignArgs);
    assert.equal(foreignAgain.error?.code,'held','ASSERT_FOREIGN_FILL_ONE_SHOT');
    await result('approval.cancel',{id:foreignAgain.error!.approval!.id});
    const notPassword=await call('type',{tab:loginTab.id,selector:'[name=username]',secret:'Helper fixture'});
    assert.ok(notPassword.error&&/only a password field/.test(notPassword.error.message),'ASSERT_FILL_PASSWORD_FIELD_ONLY');
    await action('type',{tab:loginTab.id,selector:'[name=username]',text:username});
    const heldFill=await call('type',{tab:loginTab.id,selector:'[name=password]',secret:'Helper fixture'});
    assert.equal(heldFill.error?.code,'held','ASSERT_FILL_HELD_LIKE_SIGNIN');
    const fillCard=(await result('approvals.list') as {pending:{id:string;kind:string;site?:string}[]}).pending.find(a=>a.id===heldFill.error!.approval!.id);
    assert.ok(fillCard&&fillCard.kind==='signin'&&fillCard.site===site,'ASSERT_FILL_CARD_IS_SIGNIN_REMEMBERABLE: '+JSON.stringify(fillCard));
    await approve(heldFill.error!.approval!.id);
    const filledField=await result('type',{tab:loginTab.id,selector:'[name=password]',secret:'Helper fixture',approval:heldFill.error!.approval!.id});
    assert.ok(isRecord(filledField)&&filledField.typed===true,'ASSERT_FILL_TYPED');
    await action('click',{tab:loginTab.id,selector:'button'});
    for(let n=0;n<50;n++){const page=await result('look',{tab:loginTab.id});if(isRecord(page)&&String(page.text).includes('Signed in'))break;await pause(100);}
    assert.ok(String((await result('look',{tab:loginTab.id}) as {text:string}).text).includes('Signed in'),'ASSERT_FILL_ACCEPTED_BY_SITE');
    await result('close',{tabs:[loginTab.id]});
    console.log('PASS public broker 1Password fill: held like a sign-in; another site’s login held for one owner decision (no Always allow, single use, not waived by a remembered site); password fields only, literal passwords still denied, accepted, never shown');

    // One approval, five focus/write attempts through the real extension, one observed trusted write.
    {
      const fixture = async (mode: string) => {
        const opened = await action('open', { url: site + '/fill-retry?' + mode });
        assert.ok(isRecord(opened) && typeof opened.id === 'number');
        const args = { tab: opened.id, selector: '#credential', secret: 'Other site' };
        const held = await call('type', args);
        assert.equal(held.error?.code, 'held');
        const id = held.error!.approval!.id;
        await approve(id);
        return { args, id };
      };
      const count = async (tab: number, writes: number) => {
        const page = await result('look', { tab });
        const observed = isRecord(page) ? String(page.text).match(/Writes: ([0-9]+)/)?.[1] : undefined;
        assert.equal(observed, String(writes), 'ASSERT_FILL_WRITE_COUNT');
      };
      const { args, id } = await fixture('focus');
      for (let attempt = 0; attempt < 4; attempt++) {
        const failure = await call('type', attempt === 0 ? { ...args, approval: id } : args);
        assert.equal(failure.error?.code, 'fill-not-dispatched', 'ASSERT_FILL_RETRY_REUSES_APPROVAL');
        assert.match(failure.error!.message, new RegExp(`approval ${id}; no new approval`), 'ASSERT_FILL_RETRY_REUSES_APPROVAL');
        await count(args.tab, 0);
      }
      for (const changed of [{ selector: '#other-field' }, { secret: 'Helper fixture' }]) {
        const denied = await call('type', { ...args, ...changed, approval: id });
        assert.equal(denied.error?.code, 'approval-mismatch', 'ASSERT_FILL_SCOPE_MISMATCH');
      }
      const submissions = await Promise.all([call('type', { ...args, approval: id }), call('type', { ...args, approval: id })]);
      assert.equal(submissions.filter(reply => isRecord(reply.result) && reply.result.typed === true).length, 1, 'ASSERT_FILL_ONE_WRITE');
      assert.ok(submissions.some(reply => reply.error?.code === 'approval-used' || reply.error?.code === 'approval-claimed'), 'ASSERT_FILL_ONE_WRITE');
      await count(args.tab, 1);
      const receipts = await result('approvals.list') as { pending: Record<string, unknown>[]; recent: Record<string, unknown>[] };
      const cards = [...receipts.pending, ...receipts.recent].filter(a => a.kind === 'type' && a.url === site + '/fill-retry');
      assert.deepEqual(cards.map(a => a.id), [id], 'ASSERT_FILL_ONE_CARD');
      await result('close', { tabs: [args.tab] });
      console.log('PASS retry: four proven pre-dispatch failures and one success reused one approval; concurrent replay refused, exactly one write');

      const ambiguous = await fixture('ambiguous');
      const unknownWrite = await call('type', { ...ambiguous.args, approval: ambiguous.id });
      assert.equal(unknownWrite.error?.code, 'fill-ambiguous', 'ASSERT_FILL_AMBIGUOUS');
      for (const approval of [undefined, ambiguous.id]) {
        const denied = await call('type', { ...ambiguous.args, approval });
        assert.equal(denied.error?.code, 'fill-ambiguous', 'ASSERT_FILL_AMBIGUOUS_REFUSED');
      }
      const ambiguousPage = await result('look', { tab: ambiguous.args.tab });
      assert.ok(isRecord(ambiguousPage) && /Writes: 1\b/.test(String(ambiguousPage.text)), 'ASSERT_FILL_AMBIGUOUS_ONE_WRITE');
      await result('close', { tabs: [ambiguous.args.tab] });
      console.log('PASS ambiguous: page received the write but discarded its value; retries refused with or without ID');

      const moved = await fixture('form');
      await action('click', { tab: moved.args.tab, selector: '#move' });
      const refusedForm = await call('type', { ...moved.args, approval: moved.id });
      assert.equal(refusedForm.error?.code, 'approval-mismatch', 'ASSERT_FILL_FORM_MISMATCH');
      const reloaded = await fixture('reload');
      await action('goto', { tab: reloaded.args.tab, url: site + '/fill-retry?reload' });
      const refusedDocument = await call('type', { ...reloaded.args, approval: reloaded.id });
      assert.equal(refusedDocument.error?.code, 'approval-mismatch', 'ASSERT_FILL_DOCUMENT_MISMATCH');
      await count(moved.args.tab, 0);
      await count(reloaded.args.tab, 0);
      await result('approval.cancel', { id: moved.id });
      await result('approval.cancel', { id: reloaded.id });
      await result('close', { tabs: [moved.args.tab, reloaded.args.tab] });
      console.log('PASS scope: changed item, field, form and same-URL replacement document refused before writing');
    }

    // EVAL-PASSWORDS: evaluation runs on a page with a password field and never returns what it holds.
    {
      const evalTab=await action('open',{url:site+'/prefilled'});assert.ok(isRecord(evalTab)&&typeof evalTab.id==='number');
      const values=await result('eval',{tab:evalTab.id,expression:'[...document.querySelectorAll("input")].map(i => i.value)'});
      assert.ok(isRecord(values)&&Array.isArray(values.value),'ASSERT_EVAL_ON_PASSWORD_PAGE: '+JSON.stringify(values));
      assert.deepEqual(values.value,['someone@example.test','(hidden)'],'ASSERT_EVAL_HIDES_PASSWORD_VALUES');
      const named=await call('eval',{tab:evalTab.id,expression:'document.querySelector("[name=password]").value'});
      // The one denial kept: an expression that reads a password (policy patterns in the broker, the word in the extension).
      assert.ok(named.error&&(named.error.code==='denied'||/Refusing password access/.test(named.error.message)),'ASSERT_EVAL_PASSWORD_READ_DENIED: '+JSON.stringify(named));
      await result('close',{tabs:[evalTab.id]});
      console.log('PASS public broker eval on a password page: allowed, field values hidden, direct password reads denied');
    }

    // STANDING: an agent asks once; Always allow (Touch ID) makes sign-in and creation run without a card.
    const standing=await result('grant.request',{standing:true,rules:['signin '+site,'upload '+site],minutes:5});
    assert.ok(isRecord(standing)&&Array.isArray(standing.standing)&&standing.standing.length===2,'ASSERT_STANDING_REQUEST: '+JSON.stringify(standing));
    for(const entry of standing.standing as {approval:string}[])await approve(entry.approval,true);
    const view=await result('approvals.list') as {standing:{signin:string[];uploads:string[]}};
    assert.ok(view.standing.signin.includes(site)&&view.standing.uploads.includes(site),'ASSERT_STANDING_VISIBLE: '+JSON.stringify(view.standing));
    const again=await result('grant.request',{standing:true,rules:['upload '+site],minutes:5}) as {standing:{status:string}[]};
    assert.equal(again.standing[0].status,'already allowed','ASSERT_STANDING_ALREADY');

    // NEW-LOGIN + SIGNUP-SUBMIT on a remembered site: an Ombudsman-shaped form (Confirm email, invisible reCAPTCHA,
    // no form element) is created, filled and sent with no card, and the site accepts it.
    reset();const registerTab=await action('open',{url:site+'/register'});assert.ok(isRecord(registerTab)&&typeof registerTab.id==='number');
    await action('click',{tab:registerTab.id,selector:'[name=privacy]'});
    const created=await result('signin',{tab:registerTab.id,create:{title:'Helper register',username,vault:'aaaaaaaaaaaaaaaaaaaaaaaaaa'},submit:true});
    assert.ok(isRecord(created)&&created.outcome==='submitted','ASSERT_REMEMBERED_CREATE_SUBMITS: '+JSON.stringify(created));
    assert.equal(fs.readFileSync(saves,'utf8'),'saved\nsaved\n','exactly one more NEW item, without a card');
    for(let n=0;n<50&&!String((await result('look',{tab:registerTab.id}) as {text:string}).text).includes('Signed in');n++)await pause(100);
    assert.ok(String((await result('look',{tab:registerTab.id}) as {text:string}).text).includes('Signed in'),'ASSERT_REGISTER_ACCEPTED');
    await result('close',{tabs:[registerTab.id]});
    const cards=await result('approvals.list') as {pending:{kind:string;status:string}[]};
    assert.ok(!cards.pending.some(a=>a.status==='pending'),'ASSERT_REMEMBERED_NO_CARD');
    // A remembered site fills a password without a card too.
    reset();const quietTab=await action('open',{url:site+'/login?sticky'});assert.ok(isRecord(quietTab)&&typeof quietTab.id==='number');
    const quiet=await call('type',{tab:quietTab.id,selector:'[name=password]',secret:'Helper fixture'});
    assert.equal(quiet.error,undefined,'ASSERT_REMEMBERED_FILL_NO_CARD: '+JSON.stringify(quiet.error));
    // Remembering this site for sign-in covers its own logins only: another site's login still asks every time.
    const foreignQuiet=await call('type',{tab:quietTab.id,selector:'[name=password]',secret:'Other site'});
    assert.equal(foreignQuiet.error?.code,'held','ASSERT_FOREIGN_FILL_NOT_REMEMBERED: '+JSON.stringify(foreignQuiet.error));
    await result('approval.cancel',{id:foreignQuiet.error!.approval!.id});
    await result('close',{tabs:[quietTab.id]});
    console.log('PASS public broker standing grant: asked once, shown to agents; remembered site creates, fills and submits an Ombudsman-shaped sign-up with no card');
    }
    }

    reset();const exportTab=await action('open',{url:site+'/download'});assert.ok(isRecord(exportTab)&&typeof exportTab.id==='number');
    const request={tab:exportTab.id,selector:'#export',download:output};
    if(downloadHold) {
      // Opt-in hold: the capture asks, and the signed card binds the exact path.
      const captureHeld=await call('click',request);assert.equal(captureHeld.error?.code,'held','ASSERT_DOWNLOAD_HOLD');assert.equal(fs.existsSync(output),false);
      const captureId=captureHeld.error!.approval!.id;await approve(captureId);
      // An approved path cannot be swapped to a different local target.
      const swapped=await call('click',{...request,download:output+'.other',approval:captureId});assert.ok(swapped.error);
      assert.equal(fs.existsSync(output+'.other'),false);
      // A failed binding consumes no action; obtain a new exact approval for the intended path.
      const saved=await action('click',request);assert.ok(isRecord(saved)&&saved.downloaded===true,'ASSERT_HELPER_DOWNLOAD');
      assert.equal(fs.readFileSync(output,'utf8'),'fixture generated export');
      await result('close',{tabs:[exportTab.id]});
      console.log('PASS public broker download (hold.downloads on): exact path held, swapped destination refused, generated ZIP saved on disk');
    } else {
      // Default policy: an ordinary export click with a capture returns the file, no card.
      const saved=await call('click',request);
      assert.equal(saved.error,undefined,'ASSERT_DOWNLOAD_NO_HOLD: '+JSON.stringify(saved.error));
      assert.ok(isRecord(saved.result)&&saved.result.downloaded===true&&saved.result.path===fs.realpathSync(output),'ASSERT_HELPER_DOWNLOAD');
      assert.equal(fs.readFileSync(output,'utf8'),'fixture generated export');
      const none=await result('approvals.list');assert.ok(isRecord(none)&&Array.isArray(none.pending)&&none.pending.length===0,'ASSERT_DOWNLOAD_NO_CARD');
      // The file limits still apply without a hold: no overwrite, no path outside Downloads/temp.
      const again=await call('click',request);assert.equal(again.error?.code,'denied','ASSERT_DOWNLOAD_NO_OVERWRITE');
      assert.equal(fs.readFileSync(output,'utf8'),'fixture generated export');
      const outside=await call('click',{...request,download:outsideOutput});assert.equal(outside.error?.code,'denied','ASSERT_DOWNLOAD_CONFINED');
      assert.equal(fs.existsSync(outsideOutput),false);
      await result('close',{tabs:[exportTab.id]});
      // The click's own hold survives a capture: an export button named as a delete still asks.
      const deleteTab=await action('open',{url:site+'/download?delete'});assert.ok(isRecord(deleteTab)&&typeof deleteTab.id==='number');
      const heldClick=await call('click',{tab:deleteTab.id,selector:'#export',download:output+'.delete'});
      assert.equal(heldClick.error?.code,'held','ASSERT_DOWNLOAD_KEEPS_CLICK_HOLD');assert.equal(fs.existsSync(output+'.delete'),false);
      await result('close',{tabs:[deleteTab.id]});
      console.log('PASS public broker download (default): generated ZIP saved with no card; overwrite and outside paths refused; a held click still asks');
    }

    if(!process.env.GADDI_HELPER_ONLY_DOWNLOAD&&!downloadHold) {
    reset();const lockedTab=await action('open',{url:site+'/login'});assert.ok(isRecord(lockedTab)&&typeof lockedTab.id==='number');
    fs.writeFileSync(lock,'locked');const before=Date.now();
    const unavailable=await result('signin',{tab:lockedTab.id});assert.ok(isRecord(unavailable)&&unavailable.outcome==='needs_you'&&unavailable.step==='1password');
    assert.match(String(unavailable.reason),/unavailable to agents/);assert.ok(Date.now()-before<6500,'ASSERT_HELPER_LOCK');
    await result('close',{tabs:[lockedTab.id]});
    const audit=fs.readFileSync(path.join(home,'audit.jsonl'),'utf8');safe(audit);
    console.log('PASS public broker locked case: clear needs_you/1password in under 6.5s, no credentials in output/audit');
    }
  } finally {
    bridge?.destroy();for(const client of clients)client.destroy();
    const exited=once(broker,'close');broker.kill('SIGTERM');const timer=setTimeout(()=>broker.kill('SIGKILL'),5000);await exited;clearTimeout(timer);
    safe(diagnostics);
    for(const file of [output,output+'.other',output+'.delete',outsideOutput])if(fs.existsSync(file))fs.unlinkSync(file);
  }
}
