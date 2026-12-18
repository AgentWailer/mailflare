import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {JSDOM,VirtualConsole} from 'jsdom';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

// A tab opened before a deploy still names the old hashed chunks. The new deploy no longer serves
// them, so a lazy import fails the way an import of a missing file does.
const dir=mkdtempSync(join(process.cwd(),'node_modules','stale-lazy-chunks-test-'));
const navigations=[];
const virtualConsole=new VirtualConsole();
virtualConsole.on('jsdomError',error=>{if(/navigation/i.test(error.message))navigations.push(error.message);else console.error(error);});
const dom=new JSDOM('<div id="root"></div>',{url:'https://mailflare.test/inbox/m1',pretendToBeVisual:true,virtualConsole});
for(const key of Object.getOwnPropertyNames(dom.window))if(!(key in globalThis))Object.defineProperty(globalThis,key,{value:dom.window[key],configurable:true});
for(const key of ['window','document','navigator','Event','CustomEvent','EventTarget'])Object.defineProperty(globalThis,key,{value:dom.window[key],configurable:true});
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
after(()=>{rmSync(dir,{recursive:true,force:true});dom.window.close();});

async function bundle(name,contents,gone){
	const missingChunk={name:'missing-chunk',setup(builder){builder.onResolve({filter:gone},()=>({path:'./chunk-from-the-previous-deploy.mjs',external:true}));}};
	await build({stdin:{contents,resolveDir:process.cwd(),loader:'tsx'},outfile:join(dir,`${name}.mjs`),bundle:true,platform:'node',format:'esm',packages:'external',tsconfig:'tsconfig.json',jsx:'automatic',plugins:[missingChunk],logLevel:'silent'});
	return import(pathToFileURL(join(dir,`${name}.mjs`)).href);
}
const reader=await bundle('reader',`export {DeferredReaderHtml} from './src/components/messages/deferred-reader-html';`,/\/reader-html$/);
const viewer=await bundle('viewer',`export {MessageAttachmentViewer} from './src/components/message-attachment-viewer';`,/\/attachment-risk-notice$/);
const reauth=await bundle('reauth',`export {useReauth} from './src/components/reauth/use-reauth'; export {ReauthRequiredError,ReauthCancelledError} from './src/lib/auth/reauth-client';`,/\/reauth-dialog$/);
const React=await import('react'),{act}=React,{createRoot}=await import('react-dom/client');
const settle=()=>act(async()=>new Promise(resolve=>setTimeout(resolve,10)));

async function render(t,element){
	navigations.length=0;
	document.body.innerHTML='<div id="root"></div>';
	const uncaught=[];
	const root=createRoot(document.getElementById('root'),{onUncaughtError:error=>uncaught.push(error)});
	t.after(async()=>act(async()=>root.unmount()));
	// act() hands an error no boundary caught back to its caller.
	try{
		await act(async()=>root.render(element));
		for(let i=0;i<5;i++)await settle();
	}catch(error){uncaught.push(error);}
	return uncaught;
}

function assertReloadOffered(notice){
	assert(notice,'a notice says what failed');
	assert.equal(navigations.length,0,'the page is not reloaded by itself');
	const reload=[...notice.querySelectorAll('button')].find(button=>button.textContent==='Reload page');
	assert(reload,'it offers to reload the page');
	reload.click();
	assert.equal(navigations.length,1,'and reloads when asked');
}

test('an HTML email whose reader chunk is gone says so in the reader instead of showing the error screen',async t=>{
	const uncaught=await render(t,React.createElement(reader.DeferredReaderHtml,{messageId:'m1',attachments:[],html:'<p>Your receipt</p>'}));
	assert.deepEqual(uncaught,[],'the failed import never reaches the framework error screen');
	const notice=document.querySelector('[role="alert"]');
	assert.match(notice?.textContent??'',/This email could not be loaded/);
	assertReloadOffered(notice);
});

test('an email that is all forwarded quote also says it could not be shown',async t=>{
	const uncaught=await render(t,React.createElement(reader.DeferredReaderHtml,{quoted:true,messageId:'m1',attachments:[],html:'<blockquote>Forwarded</blockquote>'}));
	assert.deepEqual(uncaught,[]);
	assert.match(document.querySelector('[role="alert"]')?.textContent??'',/This email could not be loaded/);
});

test('a flagged attachment whose warning chunk is gone explains why it cannot be downloaded',async t=>{
	const attachment={id:'a1',filename:'invoice.exe',type:'application/x-msdownload',size:10,risk:{level:'warning',reasons:[{code:'runs-code',extension:'exe'}]}};
	const uncaught=await render(t,React.createElement(viewer.MessageAttachmentViewer,{attachment,messageId:'m1',open:true,onOpenChange(){}}));
	assert.deepEqual(uncaught,[]);
	const notice=document.querySelector('[data-attachment-viewer] [role="alert"]');
	assert.match(notice?.textContent??'',/could not be loaded/);
	assert.equal(document.querySelector('[data-attachment-viewer] a[download]'),null,'the file stays behind the warning it could not show');
	assertReloadOffered(notice);
});

test('a password confirmation whose dialog chunk is gone says so, and closing it ends the waiting change',async t=>{
	let outcome;
	function Settings(){
		const {run,dialog}=reauth.useReauth();
		React.useEffect(()=>{run(async proof=>{if(!proof)throw new reauth.ReauthRequiredError({error:'Confirm',code:'reauth_required',totpRequired:false});return 'saved';}).then(value=>{outcome=value;},error=>{outcome=error;});},[run]);
		return dialog;
	}
	const uncaught=await render(t,React.createElement(Settings));
	assert.deepEqual(uncaught,[]);
	const dialog=document.querySelector('[role="dialog"]');
	assert.match(dialog?.textContent??'',/could not be loaded/);
	assert.equal(outcome,undefined,'the change waits while the notice is open');
	assert.equal(document.activeElement,dialog,'focus moves into the notice, not onto Reload, so a held Enter cannot reload');
	const close=[...dialog.querySelectorAll('button')].find(button=>button.textContent==='Close');
	await act(async()=>close.click());
	await settle();
	assert(outcome instanceof reauth.ReauthCancelledError,'closing the notice cancels the change, so the form leaves "Saving"');
	assert.equal(document.querySelector('[role="dialog"]'),null);
	assert.equal(navigations.length,0);
});
