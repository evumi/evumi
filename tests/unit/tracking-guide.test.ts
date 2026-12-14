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
 const mobile=trackingGuide('react-native',{domain:'app.test',origin:'https://stats.test',features:['outbound-links'],visitorIdentity:'browser'});
 expect(mobile[0]?.code).toContain('npm install @evumi/tracker\n');
 expect(mobile[1]?.code).toContain("from '@evumi/tracker/react-native'");
 expect(mobile[1]?.code).toContain('domain: "app.test"');
 expect(mobile[1]?.code).toContain('apiHost: "https://stats.test"');
 // The site's anonymous ID mode maps to the per-install identity; browser-only options are absent.
 expect(mobile[1]?.code).toContain('identity: "install"');
 expect(mobile[1]?.code).not.toContain('outboundLinks');
 expect(trackingGuide('react-native',{domain:'app.test',origin:'https://stats.test',features:[]})[1]?.code).not.toContain('identity');
 expect(mobile.map(step=>step.code).join('\n')).toContain('useExpoRouterScreens(analytics, usePathname(), useSegments())');
 expect(mobile.map(step=>step.code).join('\n')).toContain('trackReactNavigation(analytics, navigation)');
 for(const step of mobile)if(/\.tsx?$/.test(step.filename||''))expect(ts.transpileModule(step.code,{fileName:step.filename!.endsWith('.tsx')?'guide.tsx':'guide.ts',compilerOptions:{jsx:ts.JsxEmit.ReactJSX},reportDiagnostics:true}).diagnostics||[]).toEqual([]);
  expect(trackingGuide('html',{domain:'site.test',origin:'https://stats.test',features:['tagged-events','outbound-links']})[0]?.code).toContain('/js/script.outbound-links.tagged-events.js');
  const htmlData=trackingGuide('html',{domain:'site.test',origin:'https://stats.test',features:['web-vitals','js-errors']})[0]?.code||'';
  expect(htmlData).toContain('data-web-vitals');
  expect(htmlData).toContain('data-js-errors');
  expect(htmlData).toContain('src="https://stats.test/js/script.js"');
});
