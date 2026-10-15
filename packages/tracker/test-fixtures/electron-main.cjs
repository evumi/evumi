// ELECTRON_SMOKE_DIR points to a generated local-only renderer fixture directory.
const {app,BrowserWindow,protocol}=require('electron');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const directory=process.env.ELECTRON_SMOKE_DIR;
protocol.registerSchemesAsPrivileged([{scheme:'evumi-test',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
let current,win,server;
const results=[];
const timeout=setTimeout(()=>{console.error('Electron smoke timed out');app.exit(1);},30000);
function verify(result){
 assert.equal(result.ok,true,result.error);
 assert.equal(current.events.filter(e=>e.n==='pageview').length,5);
 assert.equal(current.events.find(e=>e.n==='Startup').u,'https://desktop.test/');
 assert.equal(current.events.find(e=>e.n==='Project created').u,'https://desktop.test/projects/:id');
 const pages=current.events.filter(e=>e.n==='pageview');
 assert.equal(pages[1].u,'https://desktop.test/projects/:id');
 assert.equal(pages[2].u,'https://desktop.test/projects/:id');
 assert.equal(pages[3].u,'https://desktop.test/projects/:id?utm_source=desktop');
 assert.ok(current.events.some(e=>e.n==='engagement'));
 for(const event of current.events){
   assert.equal(event.d,'desktop.test');
   assert.ok(event.u.startsWith('https://desktop.test/'));
   assert.ok(!JSON.stringify(event).match(/file:|evumi-test:|private|Users|email|index\.html/));
   if(event.n!=='engagement')assert.equal(event.r,null);
 }
 const web=win.webContents.getLastWebPreferences();
 assert.equal(web.contextIsolation,true);assert.equal(web.sandbox,true);assert.equal(web.nodeIntegration,false);assert.equal(web.webSecurity,true);
 results.push({protocol:current.protocol,events:current.events.length,pageviews:pages.length,engagement:current.events.filter(e=>e.n==='engagement').length,security:web.contextIsolation&&web.sandbox&&!web.nodeIntegration&&web.webSecurity});
}
async function runCase(name,origin){
 current={protocol:name,events:[]};
 const html=`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; connect-src ${origin};"><meta name="collector" content="${origin}"><script src="renderer.js" defer></script><h1>Electron SDK acceptance</h1>`;
 fs.writeFileSync(path.join(directory,'index.html'),html);
 win=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
 if(name==='file')await win.loadFile(path.join(directory,'index.html'));
 else await win.loadURL('evumi-test://app/');
}
app.whenReady().then(async()=>{
 protocol.handle('evumi-test',req=>{const url=new URL(req.url);const file=url.pathname==='/renderer.js'?'renderer.js':'index.html';return new Response(fs.readFileSync(path.join(directory,file)),{headers:{'Content-Type':file.endsWith('.js')?'text/javascript':'text/html'}});});
 server=http.createServer(async(req,res)=>{
  res.setHeader('Access-Control-Allow-Origin','*');
  if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
  let body='';for await(const chunk of req)body+=chunk;
  try{
   if(req.url==='/api/event'){current.events.push(JSON.parse(body));res.writeHead(202);res.end();}
   else if(req.url==='/result'){
    verify(JSON.parse(body));res.writeHead(200);res.end();win.destroy();
    if(results.length===1)await runCase('custom',`http://127.0.0.1:${server.address().port}`);
    else{console.log(JSON.stringify({electron:process.versions.electron,platform:process.platform,results},null,2));clearTimeout(timeout);server.close();app.exit(0);}
   }else{res.writeHead(404);res.end();}
  }catch(error){console.error(error);res.end();app.exit(1);}
 });
 server.listen(0,'127.0.0.1',()=>runCase('file',`http://127.0.0.1:${server.address().port}`));
});
app.on('window-all-closed',()=>{});
