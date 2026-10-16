import {expect,test} from 'bun:test';
import {reportPageUrl} from '../../apps/web/src/features/reports/page-url';
test('page links keep encoded paths, query and hash on the current site',()=>{
 expect(reportPageUrl('douni.one','/zh/a?x=1#sample')).toBe('https://douni.one/zh/a?x=1#sample');
 expect(reportPageUrl('example.com','/中文')).toBe('https://example.com/%E4%B8%AD%E6%96%87');
 for(const path of ['//evil.test','/\\evil.test','https://evil.test/','javascript:alert(1)','/\n/evil.test','unknown',''])expect(reportPageUrl('example.com',path)).toBeUndefined();
 expect(reportPageUrl('user:pass@example.com','/')).toBeUndefined();
 expect(reportPageUrl(undefined,'/')).toBeUndefined();
});
