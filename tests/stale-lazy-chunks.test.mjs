import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {JSDOM,VirtualConsole} from 'jsdom';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'esbuild';

// A tab opened before a deploy still names the old hashed chunks. The new deploy no longer serves
// them, so the reader's lazy import fails the way an import of a missing file does.
const dir=mkdtempSync(join(process.cwd(),'node_modules','stale-lazy-chunks-test-'));
const navigations=[];
const virtualConsole=new VirtualConsole();
virtualConsole.on('jsdomError',error=>{if(/navigation/i.test(error.message))navigations.push(error.message);else console.error(error);});
const dom=new JSDOM('<div id="root"></div>',{url:'https://mailflare.test/inbox/m1',pretendToBeVisual:true,virtualConsole});
for(const key of ['window','document','Event','CustomEvent','HTMLElement','navigator','sessionStorage'])Object.defineProperty(globalThis,key,{value:dom.window[key],configurable:true});
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
after(()=>{rmSync(dir,{recursive:true,force:true});dom.window.close();});
const missingChunk={name:'missing-chunk',setup(builder){builder.onResolve({filter:/\/reader-html$/},()=>({path:'./reader-html-from-the-previous-deploy.mjs',external:true}));}};
await build({stdin:{contents:`export {DeferredReaderHtml} from './src/components/messages/deferred-reader-html';`,resolveDir:process.cwd()},outfile:join(dir,'reader.mjs'),bundle:true,platform:'node',format:'esm',packages:'external',tsconfig:'tsconfig.json',plugins:[missingChunk],logLevel:'silent'});
const React=await import('react'),{act}=React,{createRoot}=await import('react-dom/client');
let instance=0;
const setOnline=value=>Object.defineProperty(dom.window.navigator,'onLine',{value,configurable:true});

async function openHtmlMail(t){
	// A fresh module per case: React keeps a lazy component's outcome for the life of its module.
	const {DeferredReaderHtml}=await import(`${pathToFileURL(join(dir,'reader.mjs'))}?case=${++instance}`);
	document.body.innerHTML='<div id="root"></div>';
	const uncaught=[];
	const root=createRoot(document.getElementById('root'),{onUncaughtError:error=>uncaught.push(error)});
	t.after(async()=>act(async()=>root.unmount()));
	// act() hands an error no boundary caught back to its caller.
	try{
		await act(async()=>root.render(React.createElement(DeferredReaderHtml,{messageId:'m1',attachments:[],html:'<p>Your receipt</p>'})));
		for(let i=0;i<5;i++)await act(async()=>new Promise(resolve=>setTimeout(resolve,10)));
	}catch(error){uncaught.push(error);}
	return {uncaught,content:document.getElementById('root')};
}

test('a reader chunk the new deploy no longer serves reloads the page once instead of showing the error screen',async t=>{
	sessionStorage.clear();setOnline(true);navigations.length=0;
	const {uncaught,content}=await openHtmlMail(t);
	assert.deepEqual(uncaught,[],'the failed import never reaches the framework error screen');
	assert.equal(navigations.length,1,'the page is reloaded once to fetch the current deploy');
	assert(content.children.length>0,'the loading skeleton stays until the reload');
	assert.equal(content.querySelector('[role="alert"]'),null);
});

test('a reader chunk that still fails right after that reload shows a notice instead of reloading again',async t=>{
	sessionStorage.clear();setOnline(true);navigations.length=0;
	await openHtmlMail(t);
	assert.equal(navigations.length,1);
	const {uncaught,content}=await openHtmlMail(t);
	assert.deepEqual(uncaught,[]);
	assert.equal(navigations.length,1,'no reload loop');
	const notice=content.querySelector('[role="alert"]');
	assert(notice,'the reader says the email could not be shown');
	assert.match(notice.textContent,/could not be loaded/);
	assert(notice.querySelector('button'),'and offers to reload by hand');
});

test('offline, a missing reader chunk shows the notice without reloading into the browser offline page',async t=>{
	sessionStorage.clear();setOnline(false);navigations.length=0;t.after(()=>setOnline(true));
	const {uncaught,content}=await openHtmlMail(t);
	assert.deepEqual(uncaught,[]);
	assert.equal(navigations.length,0);
	assert(content.querySelector('[role="alert"]'));
});
