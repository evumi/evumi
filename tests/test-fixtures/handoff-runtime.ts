// Container-only fixture. It never connects to an application Redis or production database.
import { serveWithHandoff } from '/tmp/handoff/handoff';
import { Database } from 'bun:sqlite';
import { createRequire } from 'node:module';
import { mkdirSync, rmdirSync, writeFileSync } from 'node:fs';
const { DuckDBInstance } = createRequire('/app/packages/analytics/package.json')('@duckdb/node-api');
const engine = process.env.TEST_ENGINE!;
const release = process.env.TEST_RELEASE!;
const deployment = serveWithHandoff({directory:'/probe/ownership',port:8123,hostname:'0.0.0.0',secret:'isolated-test-only-'.repeat(4),compatibility:'fixture-v1',bootstrap:process.env.TEST_BOOTSTRAP==='1'},()=>{
 let db:Database|undefined, duck:any, connection:any, held=false;
 return {
  async open(){
   try {mkdirSync('/probe/open-owner');held=true;} catch {writeFileSync('/probe/DUAL_OWNER','detected');throw Error('dual owner');}
   if(engine==='sqlite') {db=new Database('/probe/control.sqlite');db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY)');}
   else {duck=await DuckDBInstance.create('/probe/owner.duckdb',{memory_limit:'64MB',threads:'1'});connection=await duck.connect();await connection.run('CREATE TABLE IF NOT EXISTS receipts(id VARCHAR PRIMARY KEY)');}
   await Bun.sleep(40);
   if(process.env.TEST_FAIL_OPEN==='1')throw Error('injected open failure');
  },
  async fetch(request:Request){
   const path=new URL(request.url).pathname;
   if(path==='/slow')await Bun.sleep(150);
   if(request.method==='POST'){const id=await request.text();if(db)db.query('INSERT INTO receipts VALUES (?)').run(id);else await connection.run('INSERT INTO receipts VALUES (?)',[id]);}
   const count=db ? (db.query('SELECT count(*) AS n FROM receipts').get() as any).n : Number((await connection.runAndReadAll('SELECT count(*) AS n FROM receipts')).getRowObjects()[0].n);
   return Response.json({count,release,cookie:request.headers.get('cookie')});
  },
  async close(){db?.close();db=undefined;connection?.closeSync();connection=undefined;duck?.closeSync();duck=undefined;if(held){rmdirSync('/probe/open-owner');held=false;}}
 };
});
void deployment.ready.then(()=>console.log('READY'),()=>console.log('FAILED_CANDIDATE'));
process.on('SIGTERM',()=>{void deployment.close().then(()=>process.exit(0),()=>process.exit(1));});
