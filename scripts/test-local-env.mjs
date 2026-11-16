import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { resolveConfig } from 'vite';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launcher = path.join(app, 'scripts/with-local-env.mjs');
const configFile = path.join(app, 'vite.config.ts');
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !name.startsWith('VITE_') && !name.startsWith('SENTRY_')));
function fixture(t) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'local-env-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(dir, args, extraEnv = {}) {
  return spawnSync(process.execPath, [launcher, '--local-env-file', '.env.local', '--', ...args], {
    cwd: dir, env: { ...cleanEnv, ...extraEnv }, encoding: 'utf8', timeout: 15000,
  });
}
function fakeOprun(dir) {
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'oprun'), `#!${process.execPath}
import {readFileSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const [flag,file,sep,command,...args]=process.argv.slice(2);
if(flag!=='--env-file'||file!=='.env.local'||sep!=='--')process.exit(91);
if(!readFileSync(file,'utf8').includes('VITE_PROBE=op://synthetic/public/key'))process.exit(92);
writeFileSync('oprun-called','yes');
const child=spawn(command,args,{stdio:'inherit',env:{...process.env,VITE_PROBE:'resolved-synthetic'}});
child.on('exit',(code,signal)=>{if(signal)process.kill(process.pid,signal);else process.exitCode=code;});
`, {mode: 0o755});
  return `${bin}:${cleanEnv.PATH}`;
}

test('clean hosted checkout preserves injected env and arguments without oprun', t => {
  const dir = fixture(t);
  const result = run(dir, [process.execPath, '-e', 'console.log(JSON.stringify([process.env.VITE_PROBE,...process.argv.slice(1)]))', 'arg with spaces'],
    {VITE_PROBE:'platform-value', PATH:'/nonexistent'});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['platform-value','arg with spaces']);
});

test('existing .env.local is resolved before the child starts', t => {
  const dir = fixture(t);
  writeFileSync(path.join(dir,'.env.local'), 'VITE_PROBE=op://synthetic/public/key\n');
  const result = run(dir, [process.execPath,'-e','console.log(process.env.VITE_PROBE)'], {PATH:fakeOprun(dir)});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),'resolved-synthetic');
  assert.equal(readFileSync(path.join(dir,'oprun-called'),'utf8'),'yes');
});

test('existing local file requires oprun and never falls back to raw execution', t => {
  const dir=fixture(t);
  writeFileSync(path.join(dir,'.env.local'),'VITE_PROBE=op://synthetic/private/never-print\n');
  const result=run(dir,[process.execPath,'-e','console.log("UNSAFE-CHILD")'],{PATH:'/nonexistent'});
  assert.equal(result.status,1);
  assert.doesNotMatch(result.stdout,/UNSAFE-CHILD/);
  assert.match(result.stderr,/oprun/);
  assert.doesNotMatch(result.stderr,/never-print|op:\/\//);
});

test('shell assignments, compound commands, and failure status survive npm raw alias', t => {
  const dir=fixture(t);
  const npm=process.env.npm_execpath;
  assert.ok(npm,'Run through npm run test:local-env');
  writeFileSync(path.join(dir,'package.json'),JSON.stringify({scripts:{
    'probe:raw':`PROBE_MODE=development "${process.execPath}" -e "console.log(process.env.PROBE_MODE)" && "${process.execPath}" -e "process.exit(7)" && "${process.execPath}" -e "console.log('SHOULD-NOT-RUN')"`,
  }}));
  const result=run(dir,[process.execPath,npm,'run','probe:raw','--silent']);
  assert.equal(result.status,7,result.stderr);
  assert.match(result.stdout,/development/);
  assert.doesNotMatch(result.stdout,/SHOULD-NOT-RUN/);
});

test('npm raw aliases preserve original commands', () => {
  const scripts=JSON.parse(readFileSync(path.join(app,'package.json'),'utf8')).scripts;
  const expected={"dev": "vite --host 0.0.0.0 --port 5174", "build": "tsc -b && vite build", "preview": "vite preview --host 0.0.0.0 --port 5174"};
  for(const [name,raw] of Object.entries(expected)) {
    assert.equal(scripts[name+':raw'],raw);
    assert.equal(scripts[name],`node scripts/with-local-env.mjs --local-env-file .env.local -- npm run ${name}:raw --`);
  }
});

test('signals reach command grandchildren and preserve signal exit', {timeout:15000}, async t => {
  const dir=fixture(t);
  writeFileSync(path.join(dir,'grandchild.mjs'), `import {writeFileSync} from 'node:fs';
process.on('SIGTERM',()=>{writeFileSync('grandchild-stopped','yes');process.exit(0)});
console.log('READY');setInterval(()=>{},1000);`);
  writeFileSync(path.join(dir,'parent.mjs'), `import {spawn} from 'node:child_process';
spawn(process.execPath,['grandchild.mjs'],{stdio:'inherit'});`);
  const child=spawn(process.execPath,[launcher,'--local-env-file','.env.local','--',process.execPath,'parent.mjs'],
    {cwd:dir,env:cleanEnv,stdio:['ignore','pipe','pipe']});
  t.after(()=>{if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL')});
  const closed=once(child,'close');
  await new Promise((resolve,reject)=>{
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;if(output.includes('READY'))resolve()});
    child.on('error',reject);
    child.on('exit',()=>reject(new Error('exited before readiness')));
  });
  child.kill('SIGTERM');
  assert.deepEqual(await closed,[null,'SIGTERM']);
  assert.equal(readFileSync(path.join(dir,'grandchild-stopped'),'utf8'),'yes');
});

test('direct Vite guards normalized public references without exposing values', async t => {
  const dir=fixture(t);
  const originals=Object.fromEntries(Object.entries(process.env).filter(([name])=>name.startsWith('VITE_')||name.startsWith('SENTRY_')));
  for(const name of Object.keys(originals)) delete process.env[name];
  t.after(()=>{delete process.env.VITE_PROBE;Object.assign(process.env,originals)});
  for(const value of ['op://synthetic/private/never-print','  op://synthetic/private/never-print  ',
    '"op://synthetic/private/never-print"',"'op://synthetic/private/never-print'",'  "  op://synthetic/private/never-print  "  ']) {
    process.env.VITE_PROBE=value;
    for(const [command,isPreview] of [['build',false],['serve',false],['serve',true]]) {
      await assert.rejects(resolveConfig({root:dir,configFile,logLevel:'silent'},command,'development','development',isPreview), error=>{
        assert.match(error.message,/VITE_PROBE/);
        assert.doesNotMatch(error.message,/never-print|op:\/\//);
        return true;
      });
    }
  }
  delete process.env.VITE_PROBE;
  writeFileSync(path.join(dir,'.env.local'),'VITE_PROBE="op://synthetic/private/never-print"\n');
  await assert.rejects(resolveConfig({root:dir,configFile,logLevel:'silent'},'build'),/VITE_PROBE/);
  process.env.VITE_PROBE='platform-value';
  const resolved=await resolveConfig({root:dir,configFile,logLevel:'silent'},'build');
  assert.equal(resolved.env.VITE_PROBE,'platform-value');
});
