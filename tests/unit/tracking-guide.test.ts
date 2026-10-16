import { expect,test } from 'bun:test';
import ts from 'typescript';
import { trackingGuide,type Framework } from '../../apps/web/src/features/settings/tracking-guide';

test('installation guides generate parseable renderer examples and public npm installation',()=>{
 for(const framework of ['html','javascript','react','nextjs','tanstack','vue','electron','rest','plausible'] as Framework[]){
  for(const nextRouter of ['app','pages'] as const){
   const steps=trackingGuide(framework,{domain:'demo.evumi.test',origin:'https://stats.test',features:[],nextRouter});
   if(!['html','rest','plausible'].includes(framework)) {
    expect(steps[0]?.code).toBe("npm install @evumi/tracker");
    expect(steps[1]?.code).toContain('apiHost: "https://stats.test"');
    expect(steps[1]?.code).toContain('domain: "demo.evumi.test"');
   }
   for(const step of steps){
    if(step.filename?.endsWith('.ts')||step.filename?.endsWith('.tsx')||step.filename==='事件处理函数')expect(ts.transpileModule(step.code,{fileName:step.filename.endsWith('.tsx')?'guide.tsx':'guide.ts',compilerOptions:{jsx:ts.JsxEmit.ReactJSX},reportDiagnostics:true}).diagnostics||[]).toEqual([]);
    if(step.code.includes("track('Signup'"))expect(step.code).toContain('function onSignupSuccess()');
   }
  }
 }
 const electron=trackingGuide('electron',{domain:'desktop.test',origin:'https://stats.test',features:['outbound-links']});
 expect(electron[1]?.code).toContain('@evumi/tracker/electron');
 expect(electron[1]?.code).not.toContain('outboundLinks');
 expect(electron[2]?.code).toContain('installElectronHashRouter');
 expect(trackingGuide('html',{domain:'site.test',origin:'https://stats.test',features:['tagged-events','outbound-links']})[0]?.code).toContain('/js/script.outbound-links.tagged-events.js');
});
