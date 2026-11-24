import {expect,test} from 'bun:test';
import {apiEndpoints,apiSpecification,breakdownCardPaths,dashboardReportEndpoints,statsExamples,validStatsQuery} from '@evumi/shared';
import pkg from '../../package.json';
test('documented v2 requests are accepted by the production query validator',()=>{
 for(const sample of statsExamples('example.com'))expect(validStatsQuery(sample.body).site_id).toBe('example.com');
 const spec=apiSpecification(pkg.version);
 expect(spec.paths['/api/v2/query'].post.responses['200'].content['application/json'].schema.properties.results).toBeDefined();
 expect(new Set(Object.values(spec.paths).flatMap(path=>Object.values(path).map((op:any)=>op.operationId))).size).toBe(apiEndpoints.length + dashboardReportEndpoints.length + 2 + 4 + 4); // legacy dispatchers, segment CRUD, annotation CRUD
});

test('dashboard API reference distinguishes session/public cards from Bearer APIs and legacy dispatch', () => {
 const spec=apiSpecification(pkg.version);
 const schemas=spec.components.schemas as Record<string,any>;
 const body=(suffix:string)=>{
  const schema=spec.paths['/api/sites/{id}'+suffix].post.requestBody.content['application/json'].schema;
  return schema.$ref?schemas[schema.$ref.split('/').pop()!]:schema;
 };
 for(const [suffix] of dashboardReportEndpoints) {
  const operation=spec.paths['/api/sites/{id}'+suffix].post;
  expect(operation.security).toEqual([{dashboardSession:[]},{}]);
  expect(operation.parameters[0].description).toContain('Internal site ID');
  expect(operation.description).not.toContain('600 requests per key');
  const schema=body(suffix);
  expect(schema.properties.report).toBeUndefined();
  expect(schema.properties.dimension).toBeUndefined();
  expect(schema.properties.kind).toBeUndefined();
  expect(schema.properties.teamId).toBeUndefined();
 }
 for(const path of Object.values(breakdownCardPaths))expect(spec.paths['/api/sites/{id}'+path]).toBeDefined();
 expect(spec.paths['/api/v2/query'].post.security).toEqual([{bearerAuth:[]}]);
 expect(spec.paths['/api/sites/{id}/report'].post.deprecated).toBe(true);
 expect(spec.paths['/api/sites/{id}/seo'].post.deprecated).toBe(true);
 expect(body('/reports/current-visitors').required).toEqual([]);
 expect(body('/reports/current-visitors').properties.start).toBeUndefined();
 expect(body('/reports/metrics')).toEqual(body('/reports/overview'));
 expect(spec.paths['/api/sites/{id}/reports/metrics'].post.description).toContain('without calculating a time series');
 expect(body('/reports/property-values').required).toContain('property');
 expect(body('/reports/countries').properties.limit.maximum).toBe(250);
 expect(body('/reports/pages/details').properties.limit.default).toBe(25);
 expect(body('/reports/events').properties.sort.enum).toEqual(['name','visitors']);
 expect(body('/seo/queries').required).toEqual(['startDate','endDate']);
 expect(body('/seo/overview').properties.limit).toBeUndefined();
});
