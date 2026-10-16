import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
test('rolling deployment preserves service on failed readiness and restores routing after cutover failure',()=>{
 const result=spawnSync('python3',['-B',fileURLToPath(new URL('../../scripts/test-deploy-rolling.py',import.meta.url))],{encoding:'utf8'});
 expect(result.error).toBeUndefined();
 if(result.status!==0)throw new Error(result.stdout+result.stderr);
 expect(result.status).toBe(0);
});
