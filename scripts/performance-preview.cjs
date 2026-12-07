const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const baseline=process.argv[2]?path.resolve(process.argv[2]):path.join(root,'app.js');
const harness=`
window.MomentumStaging={};
scheduleSave=function(){};
bootApp=function(){
 currentUser='synthetic@example.invalid';hideDone=false;collapsed={};focusId=null;
 const yesterday=new Date();yesterday.setDate(yesterday.getDate()-1);
 const tomorrow=new Date();tomorrow.setDate(tomorrow.getDate()+1);
 const prior=MomentumCore.localDay(yesterday),next=MomentumCore.localDay(tomorrow);
 nodes=Array.from({length:1800},(_,i)=>({id:'perf-'+i,name:'Synthetic performance task '+i+(i%3===0?' — long task description to verify wrapping and the show full text control on narrow screens '.repeat(3):''),parentId:i%3===0?null:'perf-'+(i-1),date:i===0||i===2?TODAY:i===1?next:prior,isSection:false,done:false,retainEmpty:true}));
 render();
};
const stages={};
for(const name of ['visibleList','rowHTML','attachEvents','applyMobileStyles']){const fn=window[name];window[name]=function(...args){const t=performance.now();try{return fn.apply(this,args);}finally{stages[name]=(stages[name]||0)+performance.now()-t;}};}
const realRender=render;
render=function(...args){for(const k in stages)delete stages[k];const t=performance.now();realRender.apply(this,args);const renderMs=performance.now()-t;const m={view:activeTab,mobile:isMobile,tasks:document.querySelectorAll('.node-row').length,renderMs:Math.round(renderMs),stages:Object.fromEntries(Object.entries(stages).map(([k,v])=>[k,Math.round(v)]))};document.getElementById('perfStatus').textContent=JSON.stringify(m);requestAnimationFrame(()=>requestAnimationFrame(()=>{m.twoFrameMs=Math.round(performance.now()-t);document.getElementById('perfStatus').textContent=JSON.stringify(m);}));};
`;
const server=http.createServer((req,res)=>{
 const u=new URL(req.url,'http://localhost');let data,type='text/javascript';
 if(u.pathname==='/'||u.pathname==='/before'||u.pathname==='/after'){
  const variant=u.pathname==='/before'?'before':'after';
  data=fs.readFileSync(path.join(root,'index.html'),'utf8').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link[^>]+rel="manifest"[^>]*>/g,'');
  data+='<pre id="perfStatus" style="position:fixed;bottom:0;background:white;color:black;z-index:20000;font-size:10px;max-width:100%;white-space:pre-wrap;pointer-events:none"></pre><script src="/core.js"></script><script src="/app.js?variant='+variant+'"></script><script src="/harness.js"></script><script src="/mobile-viewport.js"></script>';type='text/html';
 }else if(u.pathname==='/harness.js')data=harness;
 else{const f=u.pathname==='/app.js'&&u.searchParams.get('variant')==='before'?baseline:path.resolve(root,'.'+u.pathname);if(!f.startsWith(root+path.sep)&&f!==baseline){res.writeHead(403);res.end();return;}try{data=fs.readFileSync(f);type={'.js':'text/javascript','.css':'text/css','.png':'image/png','.json':'application/json'}[path.extname(f)]||'text/plain';}catch{res.writeHead(404);res.end();return;}}
 res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; worker-src 'none'"});res.end(data);
});server.listen(8767,'127.0.0.1',()=>console.log('Synthetic-only preview http://127.0.0.1:8767/before and /after'));
