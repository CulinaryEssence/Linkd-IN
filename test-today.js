// Runs the real server against pretend LinkedIn and Google services. Nothing leaves this computer.
const http=require('http'),{spawn}=require('child_process'),fs=require('fs'),os=require('os'),path=require('path'),A=require('assert');
const {escapeCommentary,findImage}=require('./today');
A.equal(escapeCommentary('a (b) #c'),'a \\(b\\) \\#c');A.equal(findImage({steps:[{content:[{type:'image',data:'x'.repeat(200)}]}]}).mime,'image/png');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'poster-'));
for(const f of ['server.js','today.js','today.html','package.json','posts','node_modules'])fs.symlinkSync(path.join(__dirname,f),path.join(dir,f));
fs.unlinkSync(path.join(dir,'server.js'));fs.copyFileSync('server.js',path.join(dir,'server.js'));fs.unlinkSync(path.join(dir,'today.js'));fs.copyFileSync('today.js',path.join(dir,'today.js'));fs.unlinkSync(path.join(dir,'today.html'));fs.copyFileSync('today.html',path.join(dir,'today.html'));
fs.writeFileSync(path.join(dir,'token-store.json'),JSON.stringify({access_token:'t',expires_at:Date.now()+5e9,person_urn:'urn:li:person:x',name:'Test'}));
const jpg=fs.existsSync(process.env.TEST_PIC||'')?fs.readFileSync(process.env.TEST_PIC):Buffer.concat([Buffer.from([255,216]),Buffer.alloc(300,1)]);
let posts=[],pics=0,failPost=false,verdicts=['FAIL','PASS'];
const fake=http.createServer((q,s)=>{const b=[];q.on('data',c=>b.push(c));q.on('end',()=>{const raw=Buffer.concat(b).toString('latin1'),j=(o,c=200,h={})=>{s.writeHead(c,{'content-type':'application/json',...h});s.end(JSON.stringify(o))};
 if(q.url.endsWith('/interactions')){pics++;return setTimeout(()=>j({steps:[{content:[{type:'image',mime_type:'image/jpeg',data:jpg.toString('base64')}]}]}),+process.env.SLOW||20)}
 if(q.url.includes('generateContent')){const t=raw.includes('QA reviewer')?JSON.stringify({verdict:verdicts.shift()||'PASS',issues:['wrong food'],stronger_prompt:'better'}):raw.includes('food scientist')?JSON.stringify({lesson:'l',mode:'single',states:[{}]}):JSON.stringify({panels:[{label:'IMAGE',prompt:'pancakes'}]});return j({candidates:[{content:{parts:[{text:t}]}}]})}
 if(q.url.includes('/rest/images')){A.equal(q.headers['linkedin-version'],'202609');return j({value:{uploadUrl:'http://127.0.0.1:'+fake.address().port+'/up',image:'urn:li:image:1'}})}
 if(q.url==='/up')return j({},201);
 if(q.url.includes('/rest/posts')){if(failPost)return j({message:'no'},422);posts.push(JSON.parse(Buffer.from(raw,'latin1').toString()));return setTimeout(()=>j({},201,{'x-restli-id':'urn:li:share:9'}),50)}
 j({},404)})}).listen(0,async()=>{
 const F='http://127.0.0.1:'+fake.address().port,P=+process.env.TEST_PORT||4567,U='http://127.0.0.1:'+P;
 fs.writeFileSync(path.join(dir,'server.js'),fs.readFileSync('server.js','utf8').replace(/https:\/\/api\.linkedin\.com/g,F));
 fs.writeFileSync(path.join(dir,'today.js'),fs.readFileSync('today.js','utf8').replace(/https:\/\/api\.linkedin\.com/g,F));
 const env={PATH:process.env.PATH,PORT:P,DASHBOARD_PASSWORD:'pw',GEMINI_API_KEY:'k',GOOGLE_AI_BASE:F,GEMINI_BASE_URL:F+'/',NODE_ENV:'test'};
 const srv=spawn('node',['--preserve-symlinks','server.js'],{cwd:dir,env,stdio:['ignore','pipe','pipe']});let log='';srv.stdout.on('data',d=>log+=d);srv.stderr.on('data',d=>log+=d);
 const w=ms=>new Promise(r=>setTimeout(r,ms));for(let i=0;i<50&&!log.includes('running');i++)await w(100);
 if(process.env.SERVE){console.log('serving '+U);return}
 const au={authorization:'Basic '+Buffer.from('u:pw').toString('base64'),'content-type':'application/json'};
 const call=async(p,b,h=au)=>{const r=await fetch(U+p,{method:b?'POST':'GET',headers:h,body:b?JSON.stringify(b):undefined,redirect:'manual'});return{s:r.status,j:await r.json().catch(()=>null)}};
 const settle=async()=>{for(let i=0;i<80;i++){await w(50);const r=(await call('/api/today')).j;if(!r.post.busy)return r}};
 try{
  for(const p of ['/api/today','/api/drafts'])A.equal((await call(p,null,{})).s,401);
  A.equal((await fetch(U+'/auth/linkedin',{redirect:'manual'})).status,401);
  let r=(await call('/api/today')).j;A.equal(r.total,99);A.equal(r.ready,false);
  const o=n=>r.days.find(d=>d.label.startsWith('Day '+n+':')).order;const o7=o(7),o13=o(13);
  r=(await call('/api/today/start',{upTo:o7,also:[o13]})).j;A.equal(r.post.day,'Day 8');A.equal(r.done,7);
  A.equal((await call('/reminder',null,{})).j.postedToday,false);r=await settle();A.ok(r.post.imageUrl);A.equal(pics,2);A.equal(r.post.check.ok,true);
  await call('/reminder',null,{});await w(100);A.equal(pics,2);
  const id=r.post.id,ok={imageUrl:r.post.imageUrl,text:r.post.text};
  A.equal((await call('/api/today/'+id+'/approve',{...ok,text:'other'})).s,409);A.equal(posts.length,0);
  A.equal((await call('/api/today/'+id+'/approve',ok,{'content-type':'application/json'})).s,401);
  failPost=true;A.equal((await call('/api/today/'+id+'/approve',ok)).s,502);r=(await call('/api/today')).j;A.equal(r.post.day,'Day 8');A.equal(r.post.unsure,false);failPost=false;
  const two=await Promise.all([call('/api/today/'+id+'/approve',ok),call('/api/today/'+id+'/approve',ok)]);A.deepEqual(two.map(x=>x.s).sort(),[200,409]);A.equal(posts.length,1);
  A.ok(posts[0].commentary.startsWith('Confused why your pancakes'));A.equal(posts[0].visibility,'PUBLIC');A.equal(posts[0].content.media.id,'urn:li:image:1');
  r=(await call('/api/today')).j;A.equal(r.postedToday,true);A.equal(r.post.day,'Day 9');A.ok(r.lastPost.url.includes('urn:li:share:9'));
  A.equal((await call('/api/today/'+id+'/approve',ok)).s,409);A.equal(posts.length,1);
  A.equal((await call('/reminder',null,{})).j.postedToday,true);
  for(let i=0;i<8;i++){await call('/api/today/'+r.post.id+'/picture',{});await settle()}r=(await call('/api/today')).j;A.equal(pics,6);A.match(r.post.error,/Daily limit/);
  console.log('one-tap tests: all passed');srv.kill();process.exit(0)
 }catch(e){console.error(e,log);srv.kill();process.exit(1)}
});
