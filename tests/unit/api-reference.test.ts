import {expect,test} from 'bun:test';
import {apiSpecification,statsExamples,validStatsQuery} from '@evumi/shared';
import pkg from '../../package.json';
test('documented v2 requests are accepted by the production query validator',()=>{
 for(const sample of statsExamples('example.com'))expect(validStatsQuery(sample.body).site_id).toBe('example.com');
 const spec=apiSpecification(pkg.version);
 expect(spec.paths['/api/v2/query'].post.responses['200'].content['application/json'].schema.properties.results).toBeDefined();
 expect(new Set(Object.values(spec.paths).flatMap(path=>Object.values(path).map((op:any)=>op.operationId))).size).toBe(17);
});
